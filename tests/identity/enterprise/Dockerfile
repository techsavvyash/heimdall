# Disposable upstream customer directory for CI. No production image inherits it.
FROM heimdall-qualification:local
USER 0:0
ENV PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin
RUN apk add --no-cache bash curl openjdk21-jdk openssl \
    && curl -fsSL --retry 3 --proto '=https' --proto-redir '=https' \
       -o /tmp/enterprise.tar.gz https://github.com/keycloak/keycloak/releases/download/26.8.2/keycloak-26.8.2.tar.gz \
    && echo 'dd124787283918bc597628887168333465ee2a811a389e0003569e52be7e487f  /tmp/enterprise.tar.gz' | sha256sum -c - \
    && mkdir -p /opt/upstream \
    && tar -xzf /tmp/enterprise.tar.gz --strip-components=1 -C /opt/upstream \
    && rm /tmp/enterprise.tar.gz
ENV HEIMDALL_TEST_KEYCLOAK_HOME=/opt/upstream
COPY tests/identity/enterprise/*.mjs tests/identity/enterprise/
USER 70:70
ENTRYPOINT ["node", "tests/identity/enterprise/managed.mjs", "--process"]
