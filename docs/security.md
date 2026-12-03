# Security

| Risk | What Alliesense does |
| --- | --- |
| The HubSpot token or database password leaks | Both live only in `.env`. They are never shown on the page, written to logs, or included in error messages (configuration errors name the setting, not its value). |
| An error message is used to link the wrong record | Only HubSpot's own duplicate-record conflict (HTTP 409, exact wording) is read for an existing id. The record found must have the same email before it is linked. |
| SQL injection through mapping or search | Column names come only from the validated mapping (strict patterns). Every value is a query parameter. Search text is escaped for `ILIKE`. |
| A database connection is intercepted | TLS certificates are verified by default; a provider's CA can be supplied with `DATABASE_CA_FILE`. Verification is skipped only with an explicit `sslmode=no-verify`. |
| A website in your browser reaches the page on localhost | The server answers only for `localhost`, IP addresses, the `PUBLIC_URL` host and `ALLOWED_HOSTS`, which blocks DNS rebinding. Writes need a same-origin request. |
| Someone else claims a fresh install | Creating the owner from anywhere but this computer needs a one-time setup code printed in the log. |
| A delete on one side wipes the other | Deletes are recorded, not copied, unless `PROPAGATE_DELETES=true`. |
| Password guessing | scrypt hashes; sign-in limits per email, per address and per device. |

Report a vulnerability privately through GitHub's security advisories for this repository.
