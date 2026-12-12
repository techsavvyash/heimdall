package main

import (
	"context"
	"net/http"
	"net/url"

	h "github.com/techsavvyash/heimdall/sdk/go"
)

func waitAtGate(ctx context.Context, transport http.RoundTripper, target string) error {
	endpoint, err := url.Parse(target)
	if err != nil || endpoint.Scheme != "http" || endpoint.Hostname() != "127.0.0.1" ||
		endpoint.Port() == "" || endpoint.User != nil {
		return h.ErrInvalidArgument
	}
	request, err := http.NewRequestWithContext(ctx, http.MethodPost, target, nil)
	if err != nil {
		return h.ErrInvalidArgument
	}
	result, err := transport.RoundTrip(request)
	if err != nil {
		return h.ErrUnavailable
	}
	defer result.Body.Close()
	if result.StatusCode != http.StatusNoContent {
		return h.ErrUnavailable
	}
	return nil
}

type refreshGateTransport struct {
	base http.RoundTripper
}

func (t refreshGateTransport) RoundTrip(req *http.Request) (*http.Response, error) {
	result, err := t.base.RoundTrip(req)
	if err != nil {
		return result, err
	}
	scope, _ := req.Context().Value(controllerKey{}).(*controls)
	if scope == nil || scope.RefreshGate == "" || req.Method != http.MethodPost ||
		req.URL.String() != scope.refreshIssuer+"/oauth/v2/token" || result.StatusCode != http.StatusOK {
		return result, nil
	}
	if err := waitAtGate(req.Context(), t.base, scope.RefreshGate); err != nil {
		_ = result.Body.Close()
		return nil, err
	}
	return result, nil
}
