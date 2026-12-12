{{- define "heimdall.labels" -}}
app.kubernetes.io/name: heimdall
app.kubernetes.io/instance: {{ .root.Release.Name }}
app.kubernetes.io/component: {{ .component }}
{{- end -}}

{{- define "heimdall.issuer.scheme" -}}
{{- ternary "https" "http" .Values.issuer.tls -}}
{{- end -}}

{{- define "heimdall.issuer.authority" -}}
{{- $port := int .Values.issuer.port -}}
{{- if or (and .Values.issuer.tls (eq $port 443)) (and (not .Values.issuer.tls) (eq $port 80)) -}}
{{- .Values.issuer.host -}}
{{- else -}}
{{- printf "%s:%d" .Values.issuer.host $port -}}
{{- end -}}
{{- end -}}

{{- define "heimdall.issuer.origin" -}}
{{- printf "%s://%s" (include "heimdall.issuer.scheme" .) (include "heimdall.issuer.authority" .) -}}
{{- end -}}

{{- define "heimdall.validate" -}}
{{- if not (regexMatch "^[a-z0-9]([a-z0-9.-]*[a-z0-9])?$" .Values.issuer.host) -}}
{{- fail "issuer.host must be one DNS name or IPv4 address with no scheme, port, or path" -}}
{{- end -}}
{{- if or (lt (int .Values.issuer.port) 1) (gt (int .Values.issuer.port) 65535) -}}
{{- fail "issuer.port must be between 1 and 65535" -}}
{{- end -}}
{{- if and (not .Values.issuer.tls) (not (has .Values.issuer.host (list "localhost" "127.0.0.1"))) -}}
{{- fail "issuer.tls may only be disabled for a loopback issuer" -}}
{{- end -}}
{{- if and .Values.ingress.enabled (or (not .Values.issuer.tls) (empty .Values.ingress.tlsSecret)) -}}
{{- fail "ingress requires issuer.tls and an existing ingress.tlsSecret" -}}
{{- end -}}
{{- if and .Values.bootstrap.fixtureAdminSecret .Values.ingress.enabled -}}
{{- fail "the disposable fixture admin cannot be enabled with a public Ingress" -}}
{{- end -}}
{{- range $service, $image := .Values.images -}}
{{- if not (regexMatch ":.+@sha256:[0-9a-f]{64}$" $image) -}}
{{- fail (printf "images.%s must be pinned by both tag and digest" $service) -}}
{{- end -}}
{{- end -}}
{{- end -}}

{{- define "heimdall.pod.security" -}}
automountServiceAccountToken: false
enableServiceLinks: false
securityContext:
  seccompProfile:
    type: RuntimeDefault
  {{- if . }}
  fsGroup: {{ . }}
  {{- end }}
{{- end -}}

{{- define "heimdall.container.security" -}}
allowPrivilegeEscalation: false
readOnlyRootFilesystem: true
runAsNonRoot: true
runAsUser: {{ . }}
runAsGroup: {{ . }}
capabilities:
  drop: [ALL]
{{- end -}}

{{- define "heimdall.zitadel.database" -}}
- name: ZITADEL_DATABASE_POSTGRES_HOST
  value: {{ required "set postgres.zitadel.host" .Values.postgres.zitadel.host | quote }}
- name: ZITADEL_DATABASE_POSTGRES_PORT
  value: {{ .Values.postgres.zitadel.port | quote }}
- name: ZITADEL_DATABASE_POSTGRES_DATABASE
  value: {{ .Values.postgres.zitadel.database | quote }}
- name: ZITADEL_DATABASE_POSTGRES_USER_USERNAME
  value: {{ .Values.postgres.zitadel.username | quote }}
- name: ZITADEL_DATABASE_POSTGRES_USER_PASSWORD
  valueFrom:
    secretKeyRef:
      name: {{ required "set postgres.zitadel.passwordSecret" .Values.postgres.zitadel.passwordSecret | quote }}
      key: password
- name: ZITADEL_DATABASE_POSTGRES_USER_SSL_MODE
  value: {{ .Values.postgres.zitadel.sslMode | quote }}
{{- if .Values.postgres.zitadel.caSecret }}
- name: ZITADEL_DATABASE_POSTGRES_USER_SSL_ROOTCERT
  value: /run/database-ca/ca.crt
{{- end }}
{{- end -}}

{{- define "heimdall.zitadel.env" -}}
{{ include "heimdall.zitadel.database" . }}
- name: ZITADEL_MASTERKEY
  valueFrom:
    secretKeyRef:
      name: {{ required "set secrets.zitadelMasterkey" .Values.secrets.zitadelMasterkey | quote }}
      key: masterkey
- name: ZITADEL_PORT
  value: "8080"
- name: ZITADEL_EXTERNALDOMAIN
  value: {{ .Values.issuer.host | quote }}
- name: ZITADEL_EXTERNALPORT
  value: {{ .Values.issuer.port | quote }}
- name: ZITADEL_EXTERNALSECURE
  value: {{ .Values.issuer.tls | quote }}
- name: ZITADEL_TLS_ENABLED
  value: "false"
- name: ZITADEL_TELEMETRY_ENABLED
  value: "false"
- name: ZITADEL_LOG_LEVEL
  value: warn
- name: ZITADEL_DEFAULTINSTANCE_FEATURES_LOGINV2_REQUIRED
  value: "true"
- name: ZITADEL_DEFAULTINSTANCE_FEATURES_LOGINV2_BASEURI
  value: {{ printf "%s/ui/v2/login/" (include "heimdall.issuer.origin" .) | quote }}
- name: ZITADEL_OIDC_DEFAULTLOGINURLV2
  value: {{ printf "%s/ui/v2/login/login?authRequest=" (include "heimdall.issuer.origin" .) | quote }}
- name: ZITADEL_OIDC_DEFAULTLOGOUTURLV2
  value: {{ printf "%s/ui/v2/login/logout?post_logout_redirect=" (include "heimdall.issuer.origin" .) | quote }}
- name: ZITADEL_SAML_DEFAULTLOGINURLV2
  value: {{ printf "%s/ui/v2/login/login?samlRequest=" (include "heimdall.issuer.origin" .) | quote }}
{{- end -}}

{{- define "heimdall.openfga.database" -}}
- name: OPENFGA_DATASTORE_ENGINE
  value: postgres
- name: OPENFGA_DATASTORE_URI
  valueFrom:
    secretKeyRef:
      name: {{ required "set postgres.openfga.dsnSecret" .Values.postgres.openfga.dsnSecret | quote }}
      key: uri
{{- end -}}

{{- define "heimdall.zitadel.systemUsers" -}}
{{- $login := dict "Path" "/run/public-keys/login/tls.crt" "Memberships" (list (dict "MemberType" "System" "Roles" (list "IAM_LOGIN_CLIENT"))) -}}
{{- $accounts := dict "login-client" $login -}}
{{- if .Values.bootstrap.fixtureAdminSecret -}}
{{- $fixture := dict "Path" "/run/public-keys/fixture/tls.crt" "Memberships" (list (dict "MemberType" "System" "Roles" (list "IAM_OWNER"))) -}}
{{- $_ := set $accounts "heimdall-fixture-admin" $fixture -}}
{{- end -}}
{{- $accounts | toJson -}}
{{- end -}}

{{- define "heimdall.databaseCa.mount" -}}
- name: {{ . }}
  mountPath: /run/database-ca
  readOnly: true
{{- end -}}

{{- define "heimdall.databaseCa.volume" -}}
- name: {{ .name }}
  secret:
    secretName: {{ .secret | quote }}
    items:
      - key: ca.crt
        path: ca.crt
{{- end -}}
