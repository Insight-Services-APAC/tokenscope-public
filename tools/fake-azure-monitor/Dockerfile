# fake-azure-monitor — Epic 6 stub for the @azure/monitor-query response shape.
#
# Container exists so `docker compose up` brings the full stack cleanly
# per docs/build/mvp-lite-epic.md. Non-root user per CWE-732 hygiene
# even though this is a dev-only stub.
FROM node:24-slim@sha256:57701ab7c5e907b8a28c043c4ae5dad66156fc2016bc05602f07d688cf2c0202
WORKDIR /app
RUN groupadd --system app && useradd --system --gid app --create-home app \
 && chown -R app:app /app
COPY --chown=app:app package.json server.js otlp-protobuf.js ./
USER app
EXPOSE 8080
CMD ["node", "server.js"]
