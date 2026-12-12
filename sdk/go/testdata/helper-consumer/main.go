// A product using only the public SDK and its explicit test package.
package main

import (
	"context"
	"encoding/json"
	"errors"
	h "github.com/techsavvyash/heimdall/sdk/go"
	"github.com/techsavvyash/heimdall/sdk/go/heimdalltest"
	"os"
	"time"
)

func must[T any](value T, err error) T {
	if err != nil {
		panic("unexpected test helper failure")
	}
	return value
}
func code(err error) string {
	var typed *h.Error
	if !errors.As(err, &typed) {
		panic("expected a public SDK refusal")
	}
	return typed.Error()
}
func main() {
	var f struct {
		Manifest  json.RawMessage
		Options   heimdalltest.Options
		At        int64
		Workspace string
		Actions   []string
	}
	if json.NewDecoder(os.Stdin).Decode(&f) != nil {
		panic("invalid local test input")
	}
	now := f.At
	f.Options.Clock = func() time.Time { return time.UnixMilli(now) }
	client := must(heimdalltest.New(f.Manifest, f.Options))
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	actor := must(client.Authenticate(ctx, "reader"))
	tenant := client.Tenant(f.Workspace)
	read, write := f.Actions[0], f.Actions[1]
	check := func() (bool, error) { return tenant.Can(ctx, actor, read) }
	report := map[string]any{
		"pid":         os.Getpid(),
		"roles":       must(tenant.Roles(ctx, actor)),
		"decisions":   must(tenant.CheckPermissions(ctx, actor, f.Actions)),
		"permissions": must(tenant.Permissions(ctx, actor)),
		"allowed":     must(check()),
		"denied":      must(tenant.Can(ctx, actor, write)),
		"require":     code(tenant.Require(ctx, actor, write)),
	}
	if tenant.Require(ctx, actor, read) != nil {
		panic("reader rejected")
	}
	_, err := tenant.Can(ctx, actor, "unknown.permission")
	report["invalid"] = code(err)
	_, err = client.Authenticate(ctx, "unlisted")
	report["missing"] = code(err)
	for _, stage := range []heimdalltest.Dependency{heimdalltest.Authorization, heimdalltest.Audit} {
		if client.SetFailure(stage, true) != nil {
			panic("dependency missing")
		}
		_, err := check()
		report[string(stage)] = code(err)
		if client.SetFailure(stage, false) != nil {
			panic("dependency not restored")
		}
	}
	now += *f.Options.IdentityFreshnessMs - 1
	report["before"] = must(check())
	now++
	_, err = check()
	report["stale"] = code(err)
	now = f.Options.Identities[0].ExpiresAt
	_, err = check()
	report["expired"] = code(err)
	_, err = tenant.Resource("invoice", "example")
	report["unsupported"] = errors.Is(err, heimdalltest.ErrUnsupported)
	if json.NewEncoder(os.Stdout).Encode(report) != nil {
		panic("could not write result")
	}
}
