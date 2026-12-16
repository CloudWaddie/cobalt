import { Agent, request } from "undici";
import { create as contentDisposition } from "content-disposition-header";

import { env } from "../config.js";
import { destroyInternalStream } from "./manage.js";
import { getHeaders, closeRequest, closeResponse, destroyBody, pipe } from "./shared.js";

const defaultAgent = new Agent({
    maxHeaderSize: env.httpMaxHeaderSize,
});

export default async function (streamInfo, res) {
    const abortController = new AbortController();
    const shutdown = () => (
        closeRequest(abortController),
        closeResponse(res),
        destroyInternalStream(streamInfo.urls)
    );

    try {
        res.setHeader('Cross-Origin-Resource-Policy', 'cross-origin');
        res.setHeader('Content-disposition', contentDisposition(streamInfo.filename));

        const isHead = streamInfo.method === 'HEAD';
        const { body: stream, headers, statusCode } = await request(streamInfo.urls, {
            method: isHead ? 'HEAD' : 'GET',
            headers: {
                ...getHeaders(streamInfo.service),
                ...(streamInfo.headers ?? {}),
                Range: streamInfo.range,
            },
            signal: abortController.signal,
            maxRedirections: 16,
            dispatcher: defaultAgent,
        });

        res.status(statusCode);

        for (const headerName of ['accept-ranges', 'content-type', 'content-length']) {
            if (headers[headerName]) {
                res.setHeader(headerName, headers[headerName]);
            }
        }

        if (isHead) {
            destroyBody(stream);
            destroyInternalStream(streamInfo.urls);
            return res.end();
        }

        pipe(stream, res, shutdown);
    } catch {
        shutdown();
    }
}
