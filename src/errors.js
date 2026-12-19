export class S3Error extends Error {
  constructor(code, status, message) {
    super(message || code);
    this.name = 'S3Error';
    this.code = code;
    this.status = status;
  }
}

const def = (code, status, fallback) => (message) => new S3Error(code, status, message || fallback);

export const Errors = {
  NoSuchBucket: def('NoSuchBucket', 404, 'The specified bucket does not exist.'),
  NoSuchKey: def('NoSuchKey', 404, 'The specified key does not exist.'),
  NoSuchUpload: def('NoSuchUpload', 404, 'The specified multipart upload does not exist.'),
  BucketAlreadyOwnedByYou: def('BucketAlreadyOwnedByYou', 409, 'You already own this bucket.'),
  BucketNotEmpty: def('BucketNotEmpty', 409, 'The bucket you tried to delete is not empty.'),
  InvalidBucketName: def('InvalidBucketName', 400, 'The specified bucket name is not valid.'),
  InvalidPart: def('InvalidPart', 400, 'One or more of the specified parts could not be found.'),
  InvalidPartOrder: def('InvalidPartOrder', 400, 'The list of parts was not in ascending order.'),
  InvalidRange: def('InvalidRange', 416, 'The requested range is not satisfiable.'),
  AccessDenied: def('AccessDenied', 403, 'Access Denied.'),
  SignatureDoesNotMatch: def('SignatureDoesNotMatch', 403, 'The request signature we calculated does not match the signature you provided.'),
  RequestTimeTooSkewed: def('RequestTimeTooSkewed', 403, 'The difference between the request time and the server time is too large.'),
  BadDigest: def('BadDigest', 400, 'The content you specified did not match what was received.'),
  MalformedXML: def('MalformedXML', 400, 'The XML you provided was not well-formed.'),
  NotImplemented: def('NotImplemented', 501, 'This feature is not implemented.'),
  InvalidArgument: def('InvalidArgument', 400, 'Invalid argument.'),
  EntityTooLarge: def('EntityTooLarge', 413, 'Your proposed upload exceeds the maximum allowed size.'),
  MethodNotAllowed: def('MethodNotAllowed', 405, 'The specified method is not allowed against this resource.'),
  RequestTimeout: def('RequestTimeout', 408, 'The request body was not sent in time.'),
  TooManyAttempts: def('TooManyAttempts', 429, 'Too many wrong passwords. Try again later.'),
};
