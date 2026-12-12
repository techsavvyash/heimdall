package main

import (
	"bytes"
	"context"
	"crypto/hmac"
	"crypto/rand"
	"crypto/sha256"
	"database/sql"
	_ "embed"
	"encoding/base64"
	"encoding/hex"
	"errors"
	"html/template"
	"io"
	"log"
	"mime"
	"net"
	"net/http"
	"net/url"
	"os"
	"os/signal"
	"regexp"
	"slices"
	"strings"
	"syscall"
	"time"

	heimdall "github.com/techsavvyash/heimdall/sdk/go"
	"github.com/techsavvyash/heimdall/sdk/go/postgres"
)

const (
	sessionCookie = "heimdall_documents"
	flowCookie    = "heimdall_documents_flow"
	logoutCookie  = "heimdall_documents_logout"
	csp           = "default-src 'none'; style-src 'unsafe-inline'; form-action 'self'; base-uri 'none'; frame-ancestors 'none'"
)

var (
	opaquePattern = regexp.MustCompile(`^[A-Za-z0-9_-]{43}$`)
	familyPattern = regexp.MustCompile(`^[0-9a-f]{32}$`)
)

//go:embed page.html
var pageHTML string
var pageTemplate = template.Must(template.New("documents").Parse(pageHTML))

type requestError int

func (requestError) Error() string { return "invalid Documents request" }

type app struct {
	settings *settings
	runtime  *clientRuntime
}

type pageContent struct {
	Workspace, Message, Receipt, View string
}

func cookie(r *http.Request, name string) string {
	if matches := r.CookiesNamed(name); len(matches) == 1 {
		return matches[0].Value
	}
	return ""
}

func setCookie(w http.ResponseWriter, name, value, path string, seconds int) {
	if seconds < 1 {
		seconds = -1
	}
	http.SetCookie(w, &http.Cookie{
		Name: name, Value: value, Path: path, MaxAge: seconds,
		HttpOnly: true, SameSite: http.SameSiteLaxMode,
	})
}

func clearSession(w http.ResponseWriter) {
	setCookie(w, sessionCookie, "", "/", 0)
	setCookie(w, logoutCookie, "", "/logout", 0)
}

func redirect(w http.ResponseWriter, location string) {
	w.Header().Set("Location", location)
	w.WriteHeader(http.StatusSeeOther)
}

func (a *app) show(w http.ResponseWriter, status int, content pageContent) {
	content.Workspace = a.settings.WorkspaceID
	var body bytes.Buffer
	if err := pageTemplate.Execute(&body, content); err != nil {
		http.Error(w, "Documents is temporarily unavailable.", http.StatusServiceUnavailable)
		return
	}
	w.Header().Set("Content-Type", "text/html; charset=utf-8")
	w.WriteHeader(status)
	_, _ = w.Write(body.Bytes())
}

func checkWorkspace(values url.Values, workspace string) error {
	for _, id := range values["workspaceId"] {
		if id != workspace {
			return requestError(http.StatusBadRequest)
		}
	}
	return nil
}

func form(w http.ResponseWriter, r *http.Request) (url.Values, error) {
	if r.ContentLength == 0 {
		return url.Values{}, nil
	}
	if kind, _, _ := mime.ParseMediaType(r.Header.Get("Content-Type")); kind != "application/x-www-form-urlencoded" {
		return nil, requestError(http.StatusUnsupportedMediaType)
	}
	raw, err := io.ReadAll(http.MaxBytesReader(w, r.Body, 8192))
	var tooBig *http.MaxBytesError
	if errors.As(err, &tooBig) {
		return nil, requestError(http.StatusRequestEntityTooLarge)
	}
	if err != nil {
		return nil, requestError(http.StatusBadRequest)
	}
	values, err := url.ParseQuery(string(raw))
	if err != nil {
		return nil, requestError(http.StatusBadRequest)
	}
	return values, nil
}

func callbackLocation(raw string) (string, error) {
	parsed, err := url.Parse(raw)
	if err != nil || parsed.Scheme != "http" || parsed.Host != demoHost ||
		parsed.EscapedPath() != "/callback" || parsed.User != nil || parsed.Fragment != "" {
		return "", heimdall.ErrUnavailable
	}
	return parsed.RequestURI(), nil
}

func maxAge(expiresAt int64) int {
	return int(max(0, (expiresAt-time.Now().UnixMilli()+999)/1000))
}

func (a *app) logoutTag(handle, family string) string {
	d := a.settings.deployment
	mac := hmac.New(sha256.New, a.settings.storageKey)
	_, _ = io.WriteString(mac, strings.Join([]string{
		"documents-sign-out-v1", d.ProductID, d.Environment, d.ClientID, handle, family,
	}, "\x00"))
	return base64.RawURLEncoding.EncodeToString(mac.Sum(nil))
}

func (a *app) logoutTarget(r *http.Request, handle string) (string, error) {
	family, tag, found := strings.Cut(cookie(r, logoutCookie), ".")
	if !found || !familyPattern.MatchString(family) || !opaquePattern.MatchString(tag) ||
		!hmac.Equal([]byte(tag), []byte(a.logoutTag(handle, family))) {
		return "", requestError(http.StatusBadRequest)
	}
	return family, nil
}

func (a *app) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	w.Header().Set("Cache-Control", "no-store")
	w.Header().Set("Content-Security-Policy", csp)
	// Preserve Origin on form POSTs without disclosing the callback query.
	w.Header().Set("Referrer-Policy", "strict-origin")
	w.Header().Set("X-Content-Type-Options", "nosniff")

	ctx, cancel := context.WithTimeout(r.Context(), 30*time.Second)
	defer cancel()
	r = r.WithContext(ctx)
	if err := a.route(w, r); err != nil {
		a.fail(w, r, err)
	}
}

func (a *app) route(w http.ResponseWriter, r *http.Request) error {
	if r.Host != demoHost || r.URL.IsAbs() || !strings.HasPrefix(r.RequestURI, "/") ||
		strings.HasPrefix(r.RequestURI, "//") || r.URL.EscapedPath() != r.URL.Path {
		return requestError(http.StatusBadRequest)
	}
	workspace := a.settings.WorkspaceID
	values, err := url.ParseQuery(r.URL.RawQuery)
	if err != nil {
		return requestError(http.StatusBadRequest)
	}
	if err := checkWorkspace(values, workspace); err != nil {
		return err
	}
	if r.Method != http.MethodGet && !slices.Equal(r.Header.Values("Origin"), []string{demoOrigin}) {
		return requestError(http.StatusForbidden)
	}
	route := r.Method + " " + r.URL.Path
	if route == "GET /" {
		a.show(w, http.StatusOK, pageContent{View: "sign-in"})
		return nil
	}
	if !slices.Contains([]string{"POST /login", "GET /callback", "GET /documents", "POST /publish", "POST /logout"}, route) {
		return requestError(http.StatusNotFound)
	}
	if r.Method == http.MethodPost {
		values, err = form(w, r)
		if err != nil {
			return err
		}
		if err := checkWorkspace(values, workspace); err != nil {
			return err
		}
	}

	switch route {
	case "POST /login":
		return a.login(w, r, values)
	case "GET /callback":
		return a.callback(w, r)
	default:
		return a.protected(w, r, route)
	}
}

func (a *app) login(w http.ResponseWriter, r *http.Request, values url.Values) error {
	identifier, password := values["identifier"], values["password"]
	if len(identifier) != 1 || identifier[0] == "" || len(password) != 1 || password[0] == "" {
		return requestError(http.StatusBadRequest)
	}
	client, err := a.runtime.get(r.Context())
	if err != nil {
		return err
	}
	var nonce [32]byte
	if _, err := rand.Read(nonce[:]); err != nil {
		return heimdall.ErrUnavailable
	}
	browserBinding := base64.RawURLEncoding.EncodeToString(nonce[:])
	clientID := a.settings.deployment.ClientID
	prompt, err := client.SignIn().Begin(r.Context(), heimdall.SignInBegin{
		ClientID: clientID, WorkspaceID: a.settings.WorkspaceID, BrowserBinding: browserBinding,
		Intent: "sign-in", Method: "password",
	})
	if err != nil {
		return err
	}
	if prompt.Kind != "challenge" || prompt.Step != "password" {
		return heimdall.ErrUnavailable
	}
	next, err := client.SignIn().Advance(r.Context(), heimdall.SignInAdvance{
		ClientID: clientID, BrowserBinding: browserBinding, Ref: prompt.Ref, Step: "password",
		Identifier: identifier[0], Password: password[0],
	})
	if err != nil {
		return err
	}
	progress := next.Progress
	if next.Kind != "redirect" || progress == nil || progress.Step != "callback" || !opaquePattern.MatchString(progress.Ref) {
		return heimdall.ErrUnavailable
	}
	location, err := callbackLocation(progress.URL)
	if err != nil {
		return err
	}
	setCookie(w, flowCookie, browserBinding+"."+progress.Ref, "/callback", maxAge(progress.ExpiresAt))
	redirect(w, location)
	return nil
}

func (a *app) callback(w http.ResponseWriter, r *http.Request) error {
	browserBinding, ref, found := strings.Cut(cookie(r, flowCookie), ".")
	if !found || !opaquePattern.MatchString(browserBinding) || !opaquePattern.MatchString(ref) {
		return heimdall.ErrUnauthenticated
	}
	client, err := a.runtime.get(r.Context())
	if err != nil {
		return err
	}
	result, err := client.SignIn().Advance(r.Context(), heimdall.SignInAdvance{
		ClientID: a.settings.deployment.ClientID, BrowserBinding: browserBinding, Ref: ref,
		Step: "callback", CallbackURL: demoOrigin + r.URL.RequestURI(),
	})
	if err != nil {
		return err
	}
	session := result.Session
	if result.Kind != "completed" || !opaquePattern.MatchString(session.Handle) ||
		!familyPattern.MatchString(session.SessionID) {
		return heimdall.ErrUnauthenticated
	}
	seconds := maxAge(session.ExpiresAt)
	setCookie(w, flowCookie, "", "/callback", 0)
	setCookie(w, sessionCookie, session.Handle, "/", seconds)
	setCookie(w, logoutCookie, session.SessionID+"."+a.logoutTag(session.Handle, session.SessionID), "/logout", seconds)
	redirect(w, "/documents")
	return nil
}

func (a *app) protected(w http.ResponseWriter, r *http.Request, route string) error {
	handle := cookie(r, sessionCookie)
	if !opaquePattern.MatchString(handle) {
		return heimdall.ErrUnauthenticated
	}
	client, err := a.runtime.get(r.Context())
	if err != nil {
		return err
	}
	actor, err := client.Authenticate(r.Context(), heimdall.SessionCredential{
		ClientID: a.settings.deployment.ClientID, Handle: handle,
	}, heimdall.AuthenticateOptions{Activity: route != "POST /logout"})
	if err != nil {
		return err
	}
	if route == "POST /logout" {
		family, err := a.logoutTarget(r, handle)
		if err != nil {
			return err
		}
		if _, err = client.Sessions().Revoke(r.Context(), actor, family, "documents-logout-"+family); err != nil {
			return err
		}
		clearSession(w)
		redirect(w, "/")
		return nil
	}

	tenant := client.Tenant(a.settings.WorkspaceID)
	if route == "GET /documents" {
		if err := tenant.Require(r.Context(), actor, "document.read"); err != nil {
			return err
		}
		a.show(w, http.StatusOK, pageContent{})
		return nil
	}
	if err := tenant.Require(r.Context(), actor, "document.publish"); err != nil {
		return err
	}
	var receipt [16]byte
	if _, err := rand.Read(receipt[:]); err != nil {
		return heimdall.ErrUnavailable
	}
	a.show(w, http.StatusOK, pageContent{View: "published", Message: "Document published.", Receipt: hex.EncodeToString(receipt[:])})
	return nil
}

func (a *app) fail(w http.ResponseWriter, r *http.Request, err error) {
	content := pageContent{View: "sign-in", Message: "Documents is temporarily unavailable. Try again shortly."}
	status := http.StatusServiceUnavailable
	var invalid requestError
	switch {
	case errors.As(err, &invalid):
		status, content.Message = int(invalid), "Check the request and try again."
	case errors.Is(err, heimdall.ErrInvalidArgument):
		status, content.Message = http.StatusBadRequest, "Check the request and try again."
	case errors.Is(err, heimdall.ErrUnauthenticated):
		status, content.Message = http.StatusUnauthorized, "Sign in with your workspace account to continue."
	case errors.Is(err, heimdall.ErrForbidden):
		status, content.View = http.StatusForbidden, "denied"
		content.Message = "Your account does not have access to this action."
	}
	path := r.URL.Path
	if path == "/callback" {
		setCookie(w, flowCookie, "", "/callback", 0)
	}
	if status == http.StatusUnauthorized {
		if path == "/logout" {
			clearSession(w)
			redirect(w, "/")
			return
		}
		if path == "/documents" || path == "/publish" {
			clearSession(w)
		}
	}
	a.show(w, status, content)
}

func run(ctx context.Context, path string) error {
	settings, err := readSettings(path)
	if err != nil {
		return err
	}
	connector, err := postgres.NewConnector(settings.DatabaseURL)
	if err != nil {
		return err
	}
	db := sql.OpenDB(connector)
	defer db.Close()

	runtime := &clientRuntime{settings: settings, db: db}
	if _, err := runtime.get(ctx); err != nil {
		return err
	}
	listener, err := net.Listen("tcp", demoHost)
	if err != nil {
		return err
	}
	server := &http.Server{
		Handler: &app{settings: settings, runtime: runtime}, MaxHeaderBytes: 16 << 10,
		ReadHeaderTimeout: 5 * time.Second, ReadTimeout: 30 * time.Second, WriteTimeout: 35 * time.Second,
	}
	stopped := make(chan struct{})
	go func() {
		defer close(stopped)
		<-ctx.Done()
		shutdown, cancel := context.WithTimeout(context.Background(), 5*time.Second)
		defer cancel()
		_ = server.Shutdown(shutdown)
	}()

	log.Print("Documents is ready at " + demoOrigin)
	if err := server.Serve(listener); !errors.Is(err, http.ErrServerClosed) {
		return err
	}
	<-stopped
	return nil
}

func main() {
	log.SetFlags(0)
	if len(os.Args) != 2 {
		log.Fatal("Pass the path to a private Documents settings file.")
	}
	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stop()
	if err := run(ctx, os.Args[1]); err != nil {
		log.Fatal("Documents could not start. Check the private settings file and local services.")
	}
}
