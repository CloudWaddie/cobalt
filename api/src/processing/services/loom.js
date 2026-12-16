import { genericUserAgent } from "../../config.js";

const craftHeaders = id => ({
    "user-agent": genericUserAgent,
    "content-type": "application/json",
    origin: "https://www.loom.com",
    referer: `https://www.loom.com/share/${id}`,
    cookie: `loom_referral_video=${id};`,
    "x-loom-request-source": "loom_web_be851af",
});

async function fromTranscodedURL(id, dispatcher) {
    const gql = await fetch(`https://www.loom.com/api/campaigns/sessions/${id}/transcoded-url`, {
        method: "POST",
        headers: craftHeaders(id),
        body: JSON.stringify({
            force_original: false,
            password: null,
            anonID: null,
            deviceID: null
        }),
        dispatcher,
    })
    .then(r => r.status === 200 && r.json())
    .catch(() => {});

    if (gql?.url?.includes('.mp4?')) {
        return gql.url;
    }
}

async function fromRawURL(id, { mp4Only = true, dispatcher } = {}) {
    const payload = {
        anonID: crypto.randomUUID(),
        client_name: "web",
        client_version: "be851af",
        deviceID: null,
        force_original: false,
        password: null,
    };
    if (mp4Only) {
        payload.supported_mime_types = ["video/mp4"];
    }

    const gql = await fetch(`https://www.loom.com/api/campaigns/sessions/${id}/raw-url`, {
        method: "POST",
        headers: craftHeaders(id),
        body: JSON.stringify(payload),
        dispatcher,
    })
    .then(r => r.status === 200 && r.json())
    .catch(() => {});

    if (gql?.url?.includes('.mp4?')) {
        return { url: gql.url, isHLS: false };
    }
    if (!mp4Only && gql?.url?.includes('.m3u8')) {
        const pc = gql.part_credentials;
        const headers = pc?.Policy && pc?.Signature && pc?.["Key-Pair-Id"]
            ? { cookie: `CloudFront-Policy=${pc.Policy}; CloudFront-Signature=${pc.Signature}; CloudFront-Key-Pair-Id=${pc["Key-Pair-Id"]}` }
            : undefined;
        return { url: gql.url, isHLS: true, headers };
    }
}

async function getTranscript(id, dispatcher) {
    const gql = await fetch(`https://www.loom.com/graphql`, {
        method: "POST",
        headers: craftHeaders(id),
        dispatcher,
        body: JSON.stringify({
            operationName: "FetchVideoTranscriptForFetchTranscript",
            variables: {
                videoId: id,
                password: null,
            },
            query: `
                query FetchVideoTranscriptForFetchTranscript($videoId: ID!, $password: String) {
                    fetchVideoTranscript(videoId: $videoId, password: $password) {
                        ... on VideoTranscriptDetails {
                        captions_source_url
                        language
                        __typename
                        }
                        ... on GenericError {
                        message
                        __typename
                        }
                        __typename
                    }
                }`,
        })
    })
    .then(r => r.status === 200 && r.json())
    .catch(() => {});

    if (gql?.data?.fetchVideoTranscript?.captions_source_url?.includes('.vtt?')) {
        return gql.data.fetchVideoTranscript.captions_source_url;
    }
}

export default async function({ id, subtitleLang, dispatcher }) {
    let media;
    const transcoded = await fromTranscodedURL(id, dispatcher);
    if (transcoded) {
        media = { url: transcoded, isHLS: false };
    }
    media ??= await fromRawURL(id, { mp4Only: true, dispatcher });
    media ??= await fromRawURL(id, { mp4Only: false, dispatcher });

    if (!media?.url) {
        return { error: "fetch.empty" }
    }

    let subtitles;
    if (subtitleLang) {
        const transcript = await getTranscript(id, dispatcher);
        if (transcript) subtitles = transcript;
    }

    return {
        urls: media.url,
        isHLS: media.isHLS || undefined,
        headers: media.headers,
        subtitles,
        filename: `loom_${id}.mp4`,
        audioFilename: `loom_${id}_audio`
    }
}
