// This disposable host fixture demonstrates peer verification at the TLS
// boundary. The CA and every private key are ephemeral process memory.
package main

import (
	"bytes"
	"context"
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/rand"
	"crypto/sha256"
	"crypto/tls"
	"crypto/x509"
	"crypto/x509/pkix"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"math/big"
	"net"
	"net/url"
	"os"
	"time"
)

const (
	workload = "spiffe://workloads.example/lab/operations"
	other    = "spiffe://untrusted.example/lab/operations"
)

var errAmbiguous = errors.New("peer must have exactly one SPIFFE URI SAN")

type hostEvidence struct {
	SpiffeID      string `json:"spiffeId"`
	SenderBinding string `json:"senderBinding"`
}

type evidenceSet struct {
	Original hostEvidence `json:"original"`
	Rotated  hostEvidence `json:"rotated"`
	Other    hostEvidence `json:"other"`
}

type localCA struct {
	cert *x509.Certificate
	key  *ecdsa.PrivateKey
}

func authority(now time.Time, label string) (localCA, error) {
	key, err := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	if err != nil {
		return localCA{}, err
	}
	template := &x509.Certificate{
		SerialNumber: big.NewInt(1), Subject: pkix.Name{CommonName: label},
		NotBefore: now.Add(-time.Minute), NotAfter: now.Add(time.Hour),
		BasicConstraintsValid: true, IsCA: true, MaxPathLenZero: true,
		KeyUsage: x509.KeyUsageCertSign,
	}
	der, err := x509.CreateCertificate(rand.Reader, template, template, &key.PublicKey, key)
	if err != nil {
		return localCA{}, err
	}
	cert, err := x509.ParseCertificate(der)
	if err != nil {
		return localCA{}, err
	}
	return localCA{cert: cert, key: key}, nil
}

func (c localCA) issue(serial int64, purpose x509.ExtKeyUsage, ids ...string) (tls.Certificate, error) {
	key, err := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	if err != nil {
		return tls.Certificate{}, err
	}
	template := &x509.Certificate{
		SerialNumber: big.NewInt(serial), NotBefore: c.cert.NotBefore, NotAfter: c.cert.NotAfter,
		KeyUsage: x509.KeyUsageDigitalSignature, ExtKeyUsage: []x509.ExtKeyUsage{purpose},
	}
	if purpose == x509.ExtKeyUsageServerAuth {
		template.IPAddresses = []net.IP{net.IPv4(127, 0, 0, 1)}
	}
	for _, id := range ids {
		uri, err := url.Parse(id)
		if err != nil {
			return tls.Certificate{}, err
		}
		template.URIs = append(template.URIs, uri)
	}
	der, err := x509.CreateCertificate(rand.Reader, template, c.cert, &key.PublicKey, c.key)
	if err != nil {
		return tls.Certificate{}, err
	}
	return tls.Certificate{Certificate: [][]byte{der}, PrivateKey: key}, nil
}

func peerEvidence(conn *tls.Conn) (hostEvidence, error) {
	state := conn.ConnectionState()
	if !state.HandshakeComplete || len(state.VerifiedChains) == 0 ||
		len(state.VerifiedChains[0]) == 0 || len(state.PeerCertificates) == 0 ||
		!bytes.Equal(state.VerifiedChains[0][0].Raw, state.PeerCertificates[0].Raw) {
		return hostEvidence{}, errors.New("no TLS-verified peer leaf")
	}
	peer := state.PeerCertificates[0]
	if len(peer.URIs) != 1 {
		return hostEvidence{}, errAmbiguous
	}
	uri := peer.URIs[0]
	if uri.Scheme != "spiffe" || uri.Host == "" || uri.Hostname() != uri.Host ||
		uri.User != nil || uri.Opaque != "" || uri.Path == "" || uri.RawPath != "" ||
		uri.RawQuery != "" || uri.ForceQuery || uri.Fragment != "" {
		return hostEvidence{}, errors.New("invalid SPIFFE URI SAN")
	}
	sum := sha256.Sum256(peer.RawSubjectPublicKeyInfo)
	return hostEvidence{
		SpiffeID: uri.String(), SenderBinding: base64.RawURLEncoding.EncodeToString(sum[:]),
	}, nil
}

func exchange(server *tls.Config, clientRoots *x509.CertPool, peer tls.Certificate) (hostEvidence, error) {
	listener, err := net.ListenTCP("tcp4", &net.TCPAddr{IP: net.IPv4(127, 0, 0, 1)})
	if err != nil {
		return hostEvidence{}, err
	}
	defer listener.Close()
	ctx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
	defer cancel()
	deadline, _ := ctx.Deadline()
	if err := listener.SetDeadline(deadline); err != nil {
		return hostEvidence{}, err
	}

	type outcome struct {
		evidence hostEvidence
		err      error
	}
	observed := make(chan outcome, 1)
	go func() {
		connection, err := listener.AcceptTCP()
		if err != nil {
			observed <- outcome{err: err}
			return
		}
		defer connection.Close()
		receiver := tls.Server(connection, server)
		if err := receiver.HandshakeContext(ctx); err != nil {
			observed <- outcome{err: err}
			return
		}
		evidence, err := peerEvidence(receiver)
		observed <- outcome{evidence: evidence, err: err}
	}()

	// Send the selected certificate even for the wrong-CA case. Otherwise a
	// client can silently omit the leaf when the acceptable issuers differ.
	client := &tls.Config{
		MinVersion: tls.VersionTLS13, RootCAs: clientRoots,
		GetClientCertificate: func(*tls.CertificateRequestInfo) (*tls.Certificate, error) {
			return &peer, nil
		},
	}
	dialer := tls.Dialer{Config: client}
	connection, clientErr := dialer.DialContext(ctx, "tcp4", listener.Addr().String())
	if connection != nil {
		defer connection.Close()
	}

	select {
	case result := <-observed:
		if result.err == nil && clientErr != nil {
			return hostEvidence{}, clientErr
		}
		return result.evidence, result.err
	case <-ctx.Done():
		return hostEvidence{}, ctx.Err()
	}
}

func run() (evidenceSet, error) {
	now := time.Now()
	ca, err := authority(now, "ephemeral fixture authority")
	if err != nil {
		return evidenceSet{}, err
	}
	outside, err := authority(now, "unverified fixture authority")
	if err != nil {
		return evidenceSet{}, err
	}
	endpoint, err := ca.issue(2, x509.ExtKeyUsageServerAuth)
	if err != nil {
		return evidenceSet{}, err
	}
	roots := x509.NewCertPool()
	roots.AddCert(ca.cert)
	server := &tls.Config{
		MinVersion: tls.VersionTLS13, Certificates: []tls.Certificate{endpoint},
		ClientAuth: tls.RequireAndVerifyClientCert, ClientCAs: roots,
	}
	observe := func(issuer localCA, serial int64, ids ...string) (hostEvidence, error) {
		certificate, err := issuer.issue(serial, x509.ExtKeyUsageClientAuth, ids...)
		if err != nil {
			return hostEvidence{}, err
		}
		return exchange(server, roots, certificate)
	}
	unverified, err := observe(outside, 2, workload)
	var invalidChain *tls.CertificateVerificationError
	if unverified != (hostEvidence{}) || !errors.As(err, &invalidChain) {
		return evidenceSet{}, errors.New("unexpected unverified peer outcome")
	}
	ambiguous, err := observe(ca, 3, workload, other)
	if ambiguous != (hostEvidence{}) || !errors.Is(err, errAmbiguous) {
		return evidenceSet{}, errors.New("unexpected ambiguous peer outcome")
	}
	original, err := observe(ca, 4, workload)
	if err != nil {
		return evidenceSet{}, err
	}
	rotated, err := observe(ca, 5, workload)
	if err != nil {
		return evidenceSet{}, err
	}
	wrongDomain, err := observe(ca, 6, other)
	if err != nil {
		return evidenceSet{}, err
	}
	if original.SpiffeID != workload || rotated.SpiffeID != workload || wrongDomain.SpiffeID != other ||
		original.SenderBinding == rotated.SenderBinding || wrongDomain.SenderBinding == rotated.SenderBinding ||
		wrongDomain.SenderBinding == original.SenderBinding {
		return evidenceSet{}, errors.New("unexpected verified peer outcome")
	}
	return evidenceSet{Original: original, Rotated: rotated, Other: wrongDomain}, nil
}

func main() {
	evidence, err := run()
	if err == nil {
		err = json.NewEncoder(os.Stdout).Encode(evidence)
	}
	if err != nil {
		fmt.Fprintln(os.Stderr, "SPIFFE host fixture:", err)
		os.Exit(1)
	}
}
