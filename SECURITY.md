# Security policy

Please do not report vulnerabilities in public issues. Use **Security → Report a vulnerability** on the GitHub repository. Include steps to reproduce and the affected component.

Fixes are made on `main`; older releases are not patched.

## Running Nexus safely

- Set your own `ADMIN_PASSWORD` and a random `AUTH_SECRET`.
- Keep `ALLOW_SIGNUP=false` unless you mean to allow anyone to register.
- Use HTTPS (a reverse proxy) before exposing a server to the internet.
- Never commit `.env` files or signing keystores.
