FROM ghcr.io/zitadel/zitadel:v4.19.4@sha256:90a3045b80a2b5b395e1e770302076906af3a5911225af7c464b4f3bd00d0a1b AS issuer
FROM node:24.13.1-alpine3.23@sha256:4f696fbf39f383c1e486030ba6b289a5d9af541642fc78ab197e584a113b9c03 AS javascript
FROM postgres:17.11-alpine@sha256:3540c0362c809df084ffac0ae69fe794515f9de92692f02178bcdce0ef0302ac AS database

# Copy the PostgreSQL filesystem without inheriting its VOLUME, EXPOSE or entrypoint.
FROM scratch
COPY --from=database / /
COPY --from=issuer /app/zitadel /usr/local/bin/zitadel
COPY --from=javascript /usr/local/bin/node /usr/local/bin/node

ENV PATH=/usr/local/bin:/usr/bin:/bin
WORKDIR /app
COPY deploy/verification/versions.json deploy/verification/versions.json
COPY tests/issuer/*.mjs tests/issuer/
COPY tests/issuer/Dockerfile tests/issuer/Dockerfile
USER 70:70
RUN ["node", "--test", "tests/issuer/process-stack.test.mjs"]
ENTRYPOINT ["node", "tests/issuer/probe.mjs", "--process"]
