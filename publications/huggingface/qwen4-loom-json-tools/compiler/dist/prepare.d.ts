type Request = {
    [key: string]: unknown;
};
/** Returns the request to send. Throws UnsupportedSchemaError when it cannot be enforced. */
export declare function prepareRequest(request: Request): Request;
export {};
