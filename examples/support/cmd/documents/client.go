package main

import (
	"context"
	"crypto"
	"crypto/rand"
	"crypto/rsa"
	"crypto/sha256"
	"crypto/x509"
	"database/sql"
	"encoding/base64"
	"encoding/json"
	"encoding/pem"
	"errors"
	"io"
	"os"
	"regexp"
	"slices"
	"sync"
	"time"

	heimdall "github.com/techsavvyash/heimdall/sdk/go"
	"github.com/techsavvyash/heimdall/sdk/go/postgres"
)

const (
	demoHost      = "127.0.0.1:18116"
	demoOrigin    = "http://" + demoHost
	callbackURL   = demoOrigin + "/callback"
	policyVersion = "demo-v1"
	loginClient   = "login-client"
)

var workspacePattern = regexp.MustCompile(`^[A-Za-z0-9_-]{1,128}$`)
var errSettings = errors.New("invalid Documents settings")

type deployment struct {
	ClientID         string `json:"clientId"`
	ClientKey        string `json:"clientKey"`
	Environment      string `json:"environment"`
	Issuer           string `json:"issuer"`
	ProductID        string `json:"productId"`
	TransportProfile string `json:"transportProfile"`
}

type settings struct {
	Config             json.RawMessage `json:"config"`
	Manifest           json.RawMessage `json:"manifest"`
	WorkspaceID        string          `json:"workspaceId"`
	Key                string          `json:"key"`
	DatabaseURL        string          `json:"databaseUrl"`
	OpenFGAKey         string          `json:"openfgaKey"`
	ClientSecret       string          `json:"clientSecret"`
	ZitadelAPIAudience string          `json:"zitadelAPIAudience"`
	LoginKey           string          `json:"loginKey"`

	deployment deployment
	storageKey []byte
	loginKey   *rsa.PrivateKey
}

func readSettings(path string) (*settings, error) {
	file, err := os.Open(path)
	if err != nil {
		return nil, errSettings
	}
	defer file.Close()

	const maxSettingsBytes = 1_048_576
	stat, err := file.Stat()
	if err != nil || !stat.Mode().IsRegular() || stat.Mode().Perm()&0o077 != 0 || stat.Size() > maxSettingsBytes {
		return nil, errSettings
	}
	raw, err := io.ReadAll(io.LimitReader(file, maxSettingsBytes+1))
	var s settings
	var manifest struct {
		Clients map[string]struct{ RedirectURIs []string } `json:"clients"`
	}
	if err != nil || len(raw) > maxSettingsBytes || json.Unmarshal(raw, &s) != nil ||
		json.Unmarshal(s.Config, &s.deployment) != nil || json.Unmarshal(s.Manifest, &manifest) != nil ||
		s.deployment.ClientKey != "web" || s.deployment.TransportProfile != "loopback" ||
		s.deployment.ClientID == "" || s.deployment.Issuer == "" || !workspacePattern.MatchString(s.WorkspaceID) ||
		!slices.Contains(manifest.Clients["web"].RedirectURIs, callbackURL) || s.DatabaseURL == "" ||
		s.OpenFGAKey == "" || s.ClientSecret == "" || s.ZitadelAPIAudience == "" {
		return nil, errSettings
	}

	s.storageKey, err = base64.StdEncoding.Strict().DecodeString(s.Key)
	if err != nil || len(s.storageKey) != 32 || base64.StdEncoding.EncodeToString(s.storageKey) != s.Key {
		return nil, errSettings
	}
	block, _ := pem.Decode([]byte(s.LoginKey))
	if block == nil {
		return nil, errSettings
	}
	switch block.Type {
	case "PRIVATE KEY":
		key, parseErr := x509.ParsePKCS8PrivateKey(block.Bytes)
		if parseErr == nil {
			s.loginKey, _ = key.(*rsa.PrivateKey)
		}
	case "RSA PRIVATE KEY":
		s.loginKey, _ = x509.ParsePKCS1PrivateKey(block.Bytes)
	}
	if s.loginKey == nil || s.loginKey.N.BitLen() < 2048 {
		return nil, errSettings
	}
	return &s, nil
}

func (s *settings) loginCredential(ctx context.Context) (string, error) {
	if err := ctx.Err(); err != nil {
		return "", err
	}
	iat := time.Now().Unix()
	header := []byte(`{"typ":"JWT","alg":"RS256","kid":"login-client"}`)
	claims, err := json.Marshal(map[string]any{
		"sub": loginClient, "iss": loginClient, "aud": s.deployment.Issuer, "iat": iat, "exp": iat + 180,
	})
	if err != nil {
		return "", err
	}
	data := base64.RawURLEncoding.EncodeToString(header) + "." + base64.RawURLEncoding.EncodeToString(claims)
	digest := sha256.Sum256([]byte(data))
	signature, err := rsa.SignPKCS1v15(rand.Reader, s.loginKey, crypto.SHA256, digest[:])
	if err != nil {
		return "", err
	}
	return data + "." + base64.RawURLEncoding.EncodeToString(signature), nil
}

func (s *settings) createClient(ctx context.Context, db *sql.DB) (*heimdall.Client, error) {
	d := s.deployment
	storage, err := postgres.NewManagedStorage(db, postgres.StorageOptions{
		ProductID: d.ProductID, Environment: d.Environment, AuditSinks: []string{"siem"},
		BoundSessions: &postgres.BoundSessionKeys{ActiveKeyID: "demo", Keys: map[string][]byte{"demo": s.storageKey}},
	})
	if err != nil {
		return nil, err
	}
	return heimdall.New(ctx, s.Config, s.Manifest, heimdall.Options{
		Storage: storage, PolicyVersion: policyVersion,
		Credentials: heimdall.Credentials{
			ClientSecret: func(context.Context) (string, error) { return s.ClientSecret, nil },
			OpenFGAKey:   func(context.Context) (string, error) { return s.OpenFGAKey, nil },
		},
		Identity: &heimdall.IdentityOptions{
			Clients:            []heimdall.SignInClient{{ClientID: d.ClientID, Profile: "browser", RedirectURI: callbackURL}},
			LoginCredential:    s.loginCredential,
			ZitadelAPIAudience: s.ZitadelAPIAudience,
			Policy: func(context.Context, heimdall.SignInScope) (heimdall.SignInPolicy, error) {
				return heimdall.SignInPolicy{
					Revision: policyVersion, Methods: []heimdall.SignInMethod{"password"},
					Enrollment: heimdall.EnrollmentPolicy{Kind: "public"},
				}, nil
			},
		},
		ClientPolicies: []heimdall.ClientPolicy{{
			ClientID: d.ClientID, Principals: []string{"human"}, Modes: []string{"independent"},
			AllGranted: true, Administration: []string{"sessions.revoke"},
		}},
	})
}

type clientRuntime struct {
	settings *settings
	db       *sql.DB
	mu       sync.Mutex
	client   *heimdall.Client
	renewAt  time.Time
}

func (r *clientRuntime) get(ctx context.Context) (*heimdall.Client, error) {
	r.mu.Lock()
	defer r.mu.Unlock()
	if ctx.Err() != nil {
		return nil, heimdall.ErrUnavailable
	}
	start := time.Now()
	if r.client == nil || !start.Before(r.renewAt) {
		// The SDK captures the short-lived Login credential when constructed.
		client, err := r.settings.createClient(ctx, r.db)
		if err != nil {
			return nil, err
		}
		r.client, r.renewAt = client, start.Add(2*time.Minute)
	}
	return r.client, nil
}
