import { env } from "../../config.js";

const gqlURL = "https://gql.twitch.tv/gql";
const clientIdHead = { "client-id": "kimne78kx3ncx6brgo4mv6wki5h1ko" };

export default async function (obj) {
    const req_metadata = await fetch(gqlURL, {
        method: "POST",
        headers: clientIdHead,
        body: JSON.stringify({
            query: `{
            clip(slug: "${obj.clipId}") {
                broadcaster {
                    login
                }
                createdAt
                curator {
                    login
                }
                durationSeconds
                id
                medium: thumbnailURL(width: 480, height: 272)
                title
                videoQualities {
                    quality
                    sourceURL
                }
            }
        }`
        }),
        dispatcher: obj.dispatcher,
    }).then(r => r.status === 200 ? r.json() : false).catch(() => {});

    if (!req_metadata) return { error: "fetch.fail" };

    const clipMetadata = req_metadata.data?.clip;
    if (!clipMetadata) return { error: "fetch.empty" };

    if (clipMetadata.durationSeconds > env.durationLimit) {
        return { error: "content.too_long" };
    }
    if (!clipMetadata.videoQualities || !clipMetadata.broadcaster) {
        return { error: "fetch.empty" };
    }

    const req_token = await fetch(gqlURL, {
        method: "POST",
        headers: clientIdHead,
        body: JSON.stringify([
            {
                "operationName": "VideoAccessToken_Clip",
                "variables": {
                    "platform": "web",
                    "slug": obj.clipId,
                },
                "extensions": {
                    "persistedQuery": {
                        "version": 1,
                        "sha256Hash": "993d9a5131f15a37bd16f32342c44ed1e0b1a9b968c6afdb662d2cddd595f6c5"
                    }
                }
            }
        ]),
        dispatcher: obj.dispatcher,
    }).then(r => r.status === 200 ? r.json() : false).catch(() => {});

    const playbackAccessToken = req_token?.[0]?.data?.clip?.playbackAccessToken;
    if (!playbackAccessToken) return { error: "fetch.fail" };

    const formats = clipMetadata.videoQualities;
    const format = formats.find(f => f.quality === obj.quality) || formats[0];
    if (!format?.sourceURL) return { error: "fetch.empty" };

    const title = (clipMetadata.title || "").trim();
    const curatorLogin = clipMetadata.curator?.login;

    return {
        type: "proxy",
        urls: `${format.sourceURL}?${new URLSearchParams({
            sig: playbackAccessToken.signature,
            token: playbackAccessToken.value
        })}`,
        fileMetadata: {
            title,
            artist: curatorLogin
                ? `Twitch Clip by @${clipMetadata.broadcaster.login}, clipped by @${curatorLogin}`
                : `Twitch Clip by @${clipMetadata.broadcaster.login}`,
        },
        filenameAttributes: {
            service: "twitch",
            id: clipMetadata.id,
            title,
            author: curatorLogin
                ? `${clipMetadata.broadcaster.login}, clipped by ${curatorLogin}`
                : clipMetadata.broadcaster.login,
            qualityLabel: `${format.quality}p`,
            extension: 'mp4'
        },
        filename: `twitchclip_${clipMetadata.id}_${format.quality}p.mp4`,
        audioFilename: `twitchclip_${clipMetadata.id}_audio`
    }
}
