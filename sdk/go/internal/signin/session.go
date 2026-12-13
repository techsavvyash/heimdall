package signin

import (
	"context"
	"net/http"
	"time"

	"github.com/techsavvyash/heimdall/sdk/go/internal/contract"
)

// CheckSession binds an active session to the original factor and subject.
// Deleting a ZITADEL login session may leave its refresh grant usable.
func (p *ZitadelProvider) CheckSession(ctx context.Context, id, subject string, verifiedAt int64, enterprise bool) error {
	if !identifier(id, 128) || !identifier(subject, 128) || !timestamp(verifiedAt) {
		return contract.ErrUnauthenticated
	}
	type factor struct{ VerifiedAt time.Time }
	var result struct {
		Session struct {
			ID             string
			ExpirationDate *time.Time
			Factors        struct {
				User             struct{ ID string }
				Password, Intent *factor
			}
		}
	}
	ctx, cancel := context.WithTimeout(ctx, 5*time.Second)
	defer cancel()
	req, err := p.request(ctx, http.MethodGet, p.config.Issuer+"/v2/sessions/"+id, nil)
	if err != nil {
		return err
	}
	req.Header.Set("Authorization", "Bearer "+p.config.LoginCredential)
	req.Header.Set("Accept", "application/json")
	resp, err := p.call(req)
	if err != nil {
		return err
	}
	defer resp.Body.Close()
	if resp.StatusCode == http.StatusNotFound {
		return contract.ErrUnauthenticated
	}
	if resp.StatusCode != http.StatusOK {
		return contract.ErrUnavailable
	}
	if err := readJSON(ctx, resp, &result); err != nil {
		return err
	}
	s := result.Session
	if s.ID == "" || s.Factors.User.ID == "" || s.ExpirationDate != nil && s.ExpirationDate.IsZero() {
		return contract.ErrUnavailable
	}
	expected, other := s.Factors.Password, s.Factors.Intent
	if enterprise {
		expected, other = other, expected
	}
	if s.ID != id || s.Factors.User.ID != subject || expected == nil || other != nil || expected.VerifiedAt.UnixMilli() != verifiedAt || s.ExpirationDate != nil && !s.ExpirationDate.After(time.Now()) {
		return contract.ErrUnauthenticated
	}
	return nil
}
