import HLSParser from "hls-parser";
import { env } from "../../config.js";

let _token;

function getExp(token) {
    try {
        return JSON.parse(
            Buffer.from(token.split('.')[1], 'base64')
        ).exp * 1000;
    } catch {
        return 0;
    }
}

const getToken = async (dispatcher, forceRefresh = false) => {
    if (!forceRefresh && _token && getExp(_token) > Date.now() + 60_000) {
        return _token;
    }

    const req = await fetch('https://graphql.api.dailymotion.com/oauth/token', {
        method: 'POST',
        headers: {
            'Content-Type': 'application/x-www-form-urlencoded; charset=utf-8',
            'User-Agent': 'dailymotion/240213162706 CFNetwork/1492.0.1 Darwin/23.3.0',
            'Authorization': 'Basic MGQyZDgyNjQwOWFmOWU3MmRiNWQ6ODcxNmJmYTVjYmEwMmUwMGJkYTVmYTg1NTliNDIwMzQ3NzIyYWMzYQ=='
        },
        body: 'traffic_segment=&grant_type=client_credentials',
        dispatcher,
    }).then(r => r.ok && r.json()).catch(() => {});

    if (req?.access_token) {
        return _token = req.access_token;
    }
}

async function queryMedia(id, token, dispatcher) {
    return fetch('https://graphql.api.dailymotion.com/', {
        method: 'POST',
        headers: {
            'User-Agent': 'dailymotion/240213162706 CFNetwork/1492.0.1 Darwin/23.3.0',
            Authorization: `Bearer ${token}`,
            'Content-Type': 'application/json',
            'X-DM-AppInfo-Version': '7.16.0_240213162706',
            'X-DM-AppInfo-Type': 'iosapp',
            'X-DM-AppInfo-Id': 'com.dailymotion.dailymotion'
        },
        body: JSON.stringify({
            operationName: "Media",
            query: `
                query Media($xid: String!, $password: String) {
                    media(xid: $xid, password: $password) {
                    __typename
                        ... on Video {
                            xid
                            hlsURL
                            duration
                            title
                            channel {
                                displayName
                            }
                        }
                    }
                }
            `,
            variables: { xid: id }
        }),
        dispatcher,
    }).catch(() => {});
}

export default async function({ id, dispatcher }) {
    let token = await getToken(dispatcher);
    if (!token) return { error: "fetch.fail" };

    let res = await queryMedia(id, token, dispatcher);
    if (res?.status === 401) {
        _token = undefined;
        token = await getToken(dispatcher, true);
        if (!token) return { error: "fetch.fail" };
        res = await queryMedia(id, token, dispatcher);
    }

    const req = res?.status === 200 ? await res.json().catch(() => {}) : null;
    const media = req?.data?.media;

    if (media?.__typename !== 'Video' || !media.hlsURL) {
        return { error: "fetch.empty" }
    }

    if (media.duration > env.durationLimit) {
        return { error: "content.too_long" };
    }

    let manifest;
    for (let attempt = 0; attempt < 2 && !manifest; attempt++) {
        manifest = await fetch(media.hlsURL, { dispatcher })
            .then(r => r.ok && r.text())
            .catch(() => {});
    }
    if (!manifest) return { error: "fetch.fail" };

    let variants;
    try {
        variants = HLSParser.parse(manifest)?.variants || [];
    } catch {
        return { error: "fetch.fail" };
    }

    const avcVariants = variants.filter(v => v.codecs?.includes('avc1'));
    const candidates = avcVariants.length ? avcVariants : variants;
    const bestQuality = candidates.reduce((a, b) => (!a || b.bandwidth > a.bandwidth) ? b : a, null);
    if (!bestQuality?.uri) return { error: "fetch.empty" }

    const fileMetadata = {
        title: media.title,
        artist: media.channel?.displayName
    }

    return {
        urls: bestQuality.uri,
        isHLS: true,
        filenameAttributes: {
            service: 'dailymotion',
            id: media.xid,
            title: fileMetadata.title,
            author: fileMetadata.artist,
            resolution: bestQuality.resolution ? `${bestQuality.resolution.width}x${bestQuality.resolution.height}` : undefined,
            qualityLabel: bestQuality.resolution ? `${bestQuality.resolution.height}p` : undefined,
            extension: 'mp4'
        },
        fileMetadata
    }
}