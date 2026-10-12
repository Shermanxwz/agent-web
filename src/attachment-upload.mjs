function tooLarge(maxBytes) {
  const error = new Error(`Attachment exceeds the ${maxBytes} byte upload limit`);
  error.status = 413;
  error.code = 'ATTACHMENT_TOO_LARGE';
  return error;
}

export function assertDeclaredAttachmentSize(contentLength, maxBytes) {
  if (contentLength !== undefined && Number(contentLength) > maxBytes) throw tooLarge(maxBytes);
}

// Do not give pipeline the IncomingMessage itself: destroying it on a limit
// error also destroys the response socket before we can return HTTP 413.
// The caller closes the HTTP connection after the bounded error response.
export async function* boundedAttachmentBody(request, maxBytes) {
  let bytes = 0;
  for await (const chunk of request.iterator({ destroyOnReturn: false })) {
    bytes += chunk.length;
    if (bytes > maxBytes) throw tooLarge(maxBytes);
    yield chunk;
  }
}
