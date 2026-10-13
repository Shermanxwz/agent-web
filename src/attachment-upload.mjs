import { pipeline } from 'node:stream/promises';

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
// Pipeline can reject while a filesystem destination is still opening. Wait
// for its actual close before the caller unlinks its staging path, otherwise a
// late open can recreate the file after cleanup and the error response.
export async function pipeAttachmentBody(request, destination, maxBytes) {
  const closed = destination.closed
    ? Promise.resolve()
    : new Promise(resolve => destination.once('close', resolve));
  try {
    await pipeline(boundedAttachmentBody(request, maxBytes), destination);
  } finally {
    destination.destroy();
    await closed;
  }
}
