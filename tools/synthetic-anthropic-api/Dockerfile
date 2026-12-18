# synthetic-anthropic-api — mock endpoint mimicking Anthropic's
# /v1/organizations/usage_report/claude_code shape per RN-15.
# Real API: https://docs.anthropic.com/en/api/admin-api/usage-cost/get-claude-code-usage-report
# Non-root user per CWE-732 hygiene; dev-only stub.
FROM node:25-slim@sha256:81db02c4b671288a03915da9534dbd54f96d0e7c24d80ccc54f5b36b2e684370
WORKDIR /app
RUN groupadd --system app && useradd --system --gid app --create-home app \
 && chown -R app:app /app
COPY --chown=app:app package.json server.js seed.json ./
USER app
EXPOSE 8080
CMD ["node", "server.js"]
