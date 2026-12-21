# Allow-List

The `ALLOWED` environment variable restricts which requests the proxy will serve, based on the request's parameters. A request is allowed if it matches **any** rule, and it matches a rule when **every** `key=value` in that rule matches. Requests that match no rule get a `403`. If `ALLOWED` is not set, all requests are allowed.

* **`ALLOWED`** (optional): Comma-separated list of allow rules with wildcards (`*`)

  **Format:** `key=value;key=value,...`

  **Example:** `ALLOWED="owner=twbs;repository=bootstrap,owner=facebook;repository=react*"`

  With `USE_POSITIONAL_PARAMS=true`, the keys are the placeholder numbers: `ALLOWED="1=twbs;2=bootstrap,1=facebook;2=react*"`

* Values support `*` wildcards (`react*` matches `react`, `react-dom`, …) and regular-expression syntax.
* Rules are checked against the parsed request parameters, so they apply to every service.
* The startup log lists the active rules (`🛡️  Allow-list rules`).
