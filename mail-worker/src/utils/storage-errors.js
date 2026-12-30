export function isObjectNotFound(error) {
	const status = error?.$metadata?.httpStatusCode;
	const code = error?.name || error?.Code || error?.code;
	return status === 404 || code === 'NoSuchKey' || code === 'NotFound';
}
