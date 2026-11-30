/** Build objects shaped like the GaxiosErrors that googleapis throws. */
export function googleApiError(
  status: number,
  opts: { message?: string; apiStatus?: string; reason?: string } = {},
): Error {
  const err = new Error(opts.message ?? `Request failed with status code ${status}`) as Error & Record<string, unknown>;
  err.name = 'GaxiosError';
  err.status = status;
  err.response = {
    status,
    data: {
      error: {
        code: status,
        message: opts.message ?? 'error',
        ...(opts.apiStatus ? { status: opts.apiStatus } : {}),
        ...(opts.reason ? { errors: [{ reason: opts.reason, message: opts.message ?? 'error' }] } : {}),
      },
    },
  };
  return err;
}

export function oauthError(error: string, description = 'Token has been expired or revoked.'): Error {
  const err = new Error(`${error}`) as Error & Record<string, unknown>;
  err.name = 'GaxiosError';
  err.status = 400;
  err.response = { status: 400, data: { error, error_description: description } };
  return err;
}

export function networkError(code: string): Error {
  const err = new Error(`request to https://example failed, reason: ${code}`) as Error & Record<string, unknown>;
  err.name = 'GaxiosError';
  err.code = code;
  return err;
}

export function timeoutError(): Error {
  const err = new Error('The operation was aborted due to timeout');
  err.name = 'TimeoutError';
  return err;
}
