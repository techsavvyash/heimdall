package identity

// FixturePrincipals issues principals with provenance exclusive to one testing
// instance. Its marker can never match the verifier owned by a production client.
type FixturePrincipals struct {
	marker IdentityVerifier
}

func (f *FixturePrincipals) Owns(principal *Principal) bool {
	return f.marker.Owns(principal)
}

func (f *FixturePrincipals) IssueHuman(id Identity, product, environment, policy, client string, scopes []string, validatedAt, expiresAt int64) *Principal {
	return &Principal{
		owner: &f.marker, identity: id, kind: "human", clientID: client, grantedScopes: scopes,
		product: product, environment: environment, policy: policy, validatedAt: validatedAt, expiresAt: expiresAt,
	}
}
