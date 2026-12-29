// Which IAM principals may act as platform runners on the AWS_IAM routes.
//
// API Gateway's AWS_IAM authorizer only proves that *some* principal with
// `execute-api:Invoke` signed the request. The allowlist decides who is a
// runner; when it is empty nobody is.

const ROLE_ARN = /^arn:([^:]+):iam::(\d{12}):role\/(.+)$/;
const ASSUMED_ROLE_ARN = /^arn:([^:]+):sts::(\d{12}):assumed-role\/([^/]+)\/.+$/;

/**
 * API Gateway reports a role session as `assumed-role/<name>/<session>`, while
 * operators configure the role ARN (whose path STS leaves out). Both reduce to
 * the same key; role names are unique in an account whatever their path.
 */
function principalKey(arn: string): string {
  const role = ROLE_ARN.exec(arn);
  if (role) return `${role[1]}:${role[2]}:role:${role[3].split("/").at(-1)}`;
  const session = ASSUMED_ROLE_ARN.exec(arn);
  if (session) return `${session[1]}:${session[2]}:role:${session[3]}`;
  return arn;
}

export function parseRunnerIamAllowlist(value: string | undefined): ReadonlySet<string> {
  return new Set(
    (value ?? "")
      .split(",")
      .map((arn) => arn.trim())
      .filter(Boolean)
      .map(principalKey),
  );
}

export function isAllowedRunnerPrincipal(userArn: unknown, allowlist: ReadonlySet<string>): boolean {
  return typeof userArn === "string" && userArn.length > 0 && allowlist.has(principalKey(userArn));
}
