/**
 * The placeholders environments hold instead of real tokens
 * (docs/developer/credential-sidecar-plan.md). The credential sidecar next to
 * each dev container swaps a placeholder for that environment's real token on
 * requests to the provider's hosts, and only then.
 *
 * Published in the user documentation and baked into images: never change
 * them. They are not secret; outside its container a placeholder is worth
 * nothing.
 */

/** github.ibm.com: as a netrc password, `GH_TOKEN`, a Bearer or `token` value. */
export const GITHUB_PLACEHOLDER = "sh_placeholder_github_ibm_com"

/**
 * IBM's LiteLLM gateway (ete-litellm): as `ANTHROPIC_AUTH_TOKEN` (Claude
 * Code sends it as a Bearer value) or any other Bearer value.
 */
export const LITELLM_PLACEHOLDER = "sh_placeholder_ete_litellm"

/**
 * Artifactory: JWT-shaped, so the JFrog CLI takes it as an access token; the
 * placeholder text is the signature part. Header
 * `{"typ":"JWT","alg":"RS256","kid":"silicon-harbor-placeholder"}`, claims
 * `{"iss":"silicon-harbor","sub":"jfrt@silicon-harbor/users/placeholder",
 * "scp":"applied-permissions/user","aud":"*@*","jti":"silicon-harbor-placeholder"}`.
 */
export const ARTIFACTORY_PLACEHOLDER =
  "eyJ0eXAiOiJKV1QiLCJhbGciOiJSUzI1NiIsImtpZCI6InNpbGljb24taGFyYm9yLXBsYWNlaG9sZGVyIn0." +
  "eyJpc3MiOiJzaWxpY29uLWhhcmJvciIsInN1YiI6ImpmcnRAc2lsaWNvbi1oYXJib3IvdXNlcnMvcGxhY2Vob2xkZXIiLCJzY3AiOiJhcHBsaWVkLXBlcm1pc3Npb25zL3VzZXIiLCJhdWQiOiIqQCoiLCJqdGkiOiJzaWxpY29uLWhhcmJvci1wbGFjZWhvbGRlciJ9." +
  "sh_placeholder_artifactory_swg_devops_com"
