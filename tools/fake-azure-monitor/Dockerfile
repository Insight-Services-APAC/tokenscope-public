# fake-azure-monitor — Epic 6 stub for the @azure/monitor-query response shape.
#
# Container exists so `docker compose up` brings the full stack cleanly
# per docs/build/mvp-lite-epic.md. Non-root user per CWE-732 hygiene
# even though this is a dev-only stub.
FROM node:26-slim@sha256:a74d637856659a6f5bb7e8e815a0c9c0be1901711ae0d0279c1e8a53e8d0c27e
WORKDIR /app
RUN groupadd --system app && useradd --system --gid app --create-home app \
 && chown -R app:app /app
COPY --chown=app:app package.json server.js otlp-protobuf.js ./
USER app
EXPOSE 8080
CMD ["node", "server.js"]
