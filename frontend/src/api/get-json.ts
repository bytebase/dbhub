import { ApiError } from './errors';

export async function getJson<T>(
  resource: 'source' | 'sources' | 'requests',
  path: () => string,
  notFound?: string,
): Promise<T> {
  try {
    const response = await fetch(`/api/${path()}`);
    const { status, statusText } = response;
    if (response.ok) {
      try {
        return await response.json();
      } catch (err) {
        if (!(err instanceof SyntaxError)) throw err;
        throw new ApiError(`Invalid JSON response for ${resource}`, status, statusText);
      }
    }

    if (status === 404 && notFound) throw new ApiError(notFound, status, statusText);

    // Request history also accepts JSON errors without a JSON content type.
    const readError = resource === 'requests' || response.headers.get('content-type')?.includes('application/json');
    const message = readError
      ? await response.json().then(data => data.error).catch(() => statusText)
      : statusText;
    throw new ApiError(`Failed to fetch ${resource}: ${message}`, status, statusText);
  } catch (err) {
    if (err instanceof ApiError) throw err;
    throw new ApiError(err instanceof Error ? err.message : 'Network error', 0);
  }
}
