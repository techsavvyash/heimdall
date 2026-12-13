#!/bin/sh
set -eu

revision=${1:?Pass a pushed SDK tag or commit}
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
cd "$work"
export GOWORK=off
module=github.com/techsavvyash/heimdall/sdk/go
go mod init example.test/heimdall-consumer
go get "$module@$revision"
cat > main.go <<'GO'
package main

import (
	"context"
	"errors"

	heimdall "github.com/techsavvyash/heimdall/sdk/go"
	"github.com/techsavvyash/heimdall/sdk/go/postgres"
	"github.com/techsavvyash/heimdall/sdk/go/provisioning"
)

func main() {
	_, err := heimdall.New(context.Background(), []byte("{}"), []byte("{}"), heimdall.Options{})
	if !errors.Is(err, heimdall.ErrInvalidArgument) {
		panic("invalid configuration accepted")
	}
	_ = postgres.NewManagedStorage
	_ = provisioning.PrepareEnterpriseProvider
	var _ heimdall.MembershipImportPolicy = func(_ context.Context, scope heimdall.MembershipImportScope) (bool, error) {
		return scope.WorkspaceID == "acme", nil
	}
	var _ func(*heimdall.Memberships, context.Context, string, heimdall.MembershipImportInput) (heimdall.MembershipStatus, error) = (*heimdall.Memberships).ImportMember
	var _ func(*heimdall.Memberships, context.Context, string, heimdall.MembershipInput) (heimdall.MembershipStatus, error) = (*heimdall.Memberships).ImportOwner
	var _ func(*heimdall.Tenant, context.Context, *heimdall.Principal, heimdall.WorkspaceRetirementInput) (heimdall.WorkspaceRetirementStatus, error) = (*heimdall.Tenant).Retire
	_ = provisioning.RecoverWorkspaceRetirement
}
GO
go mod tidy
go run .
go list -m "$module"
