import { genericUserAgent } from "../../config.js";
import { resolveRedirectingURL } from "../url.js";
import { randomBytes } from 'node:crypto';
import HLS from "hls-parser";

const videoRegex = /"url":"(https:\/\/v1\.pinimg\.com\/videos\/.*?)"/g;
const imageRegex = /src="(https:\/\/i\.pinimg\.com\/[^"]+\.(jpg|gif))"/g;
const notFoundRegex = /"__typename"\s*:\s*"PinNotFound"/;

let cachedSessionCookie = null;

function updateSessionCookie(response) {
    const setCookies = response.headers.getSetCookie?.() || [];
    if (!setCookies.length) return;

    const jar = new Map();
    if (cachedSessionCookie) {
        for (const pair of cachedSessionCookie.split("; ")) {
            const idx = pair.indexOf("=");
            if (idx > 0) jar.set(pair.slice(0, idx), pair.slice(idx + 1));
        }
    }
    for (const raw of setCookies) {
        const pair = raw.split(";")[0];
        const idx = pair.indexOf("=");
        if (idx > 0) jar.set(pair.slice(0, idx), pair.slice(idx + 1));
    }
    cachedSessionCookie = [...jar.entries()].map(([k, v]) => `${k}=${v}`).join("; ");
}

async function resolveHLS(m3u8Url, entityId, dispatcher) {
    const hlsManifest = await fetch(m3u8Url, { dispatcher }).then(r => r.text()).catch(() => {});
    if (!hlsManifest) return;

    const parsedHlsManifest = HLS.parse(hlsManifest);
    if (parsedHlsManifest.isMasterPlaylist) {
        const baseUrl = m3u8Url.slice(0, m3u8Url.lastIndexOf("/"));
        const bestVariant = parsedHlsManifest.variants
            .sort((a, b) => b.bandwidth - a.bandwidth)
            .at(0);

        if (!bestVariant) return;

        const videoUrl = `${baseUrl}/${bestVariant.uri}`;
        const audioUrl = bestVariant.audio?.length > 0 ? `${baseUrl}/${bestVariant.audio[0].uri}` : null;

        return {
            urls: audioUrl ? [videoUrl, audioUrl] : videoUrl,
            isHLS: true,
            filename: `pinterest_${entityId}.mp4`,
        };
    }

    return {
        urls: m3u8Url,
        isHLS: true,
        filename: `pinterest_${entityId}.mp4`,
    };
}

function pickBestMp4FromVideoList(videoList) {
    if (!videoList || typeof videoList !== "object") return null;
    const mp4s = Object.values(videoList)
        .filter(v => v?.url?.endsWith(".mp4"))
        .sort((a, b) => ((b.width || 0) * (b.height || 0)) - ((a.width || 0) * (a.height || 0)));
    return mp4s[0] || null;
}

async function extractFromPinResourceData(pinData, id, dispatcher) {
    const entityId = pinData.id || id;

    // 1. Regular video pin
    if (pinData.videos?.video_list) {
        const bestMp4 = pickBestMp4FromVideoList(pinData.videos.video_list);
        if (bestMp4) {
            return {
                urls: bestMp4.url,
                filename: `pinterest_${entityId}.mp4`,
                audioFilename: `pinterest_${entityId}_audio`,
            };
        }
        const hlsEntry = pinData.videos.video_list.V_HLSV4 ?? pinData.videos.video_list.V_HLSV3_MOBILE;
        if (hlsEntry?.url?.endsWith(".m3u8")) {
            const hls = await resolveHLS(hlsEntry.url, entityId, dispatcher);
            if (hls) return hls;
        }
    }

    // 2. Story pin video
    const storyBlocks = pinData.story_pin_data?.pages?.flatMap(page => page.blocks || []);
    if (storyBlocks?.length) {
        const videoBlock = storyBlocks.find(block => block?.video?.video_list);
        if (videoBlock) {
            const videoList = videoBlock.video.video_list;
            const hlsEntry = videoList.V_HLSV4 ?? videoList.V_HLSV3_MOBILE;
            if (hlsEntry?.url?.endsWith(".m3u8")) {
                const hls = await resolveHLS(hlsEntry.url, entityId, dispatcher);
                if (hls) return hls;
            }
            const bestMp4 = pickBestMp4FromVideoList(videoList);
            if (bestMp4) {
                return {
                    urls: bestMp4.url,
                    filename: `pinterest_${entityId}.mp4`,
                    audioFilename: `pinterest_${entityId}_audio`,
                };
            }
        }
    }

    // 3. Image / GIF
    if (pinData.images) {
        let bestQuality = pinData.images.orig;
        if (!bestQuality) {
            for (const image of Object.values(pinData.images)) {
                if (!image?.url) continue;
                const size = Math.max(image.height || 0, image.width || 0);
                if (!bestQuality || size > Math.max(bestQuality.height || 0, bestQuality.width || 0)) {
                    bestQuality = image;
                }
            }
            if (bestQuality?.url && /\/\d+x\//.test(bestQuality.url)) {
                const origUrl = bestQuality.url.replace(/\/\d+x\//, "/originals/");
                const head = await fetch(origUrl, { method: "HEAD", dispatcher }).catch(() => {});
                if (head?.ok) {
                    bestQuality = { ...bestQuality, url: origUrl };
                }
            }
        }
        if (bestQuality?.url) {
            const imageType = bestQuality.url.endsWith(".gif") ? "gif" : "jpg";
            return {
                urls: bestQuality.url,
                isPhoto: true,
                filename: `pinterest_${entityId}.${imageType}`,
            };
        }
    }
}

async function fetchFromPidgets(id, dispatcher) {
    if (!/^\d+$/.test(id)) return;
    const url = `https://widgets.pinterest.com/v3/pidgets/pins/info/?pin_ids=${id}`;
    const response = await fetch(url, {
        headers: { "user-agent": genericUserAgent },
        dispatcher,
    }).catch(() => {});
    if (!response?.ok) return;

    const body = await response.json().catch(() => null);
    const pinData = body?.data?.[0];
    if (!pinData) return;

    return extractFromPinResourceData(pinData, id, dispatcher);
}

async function fetchFromPinResource(id, dispatcher) {
    const dataParam = encodeURIComponent(JSON.stringify({
        options: { id, field_set_key: "unauth_react_main_pin" }
    }));
    const url = `https://www.pinterest.com/resource/PinResource/get/?source_url=/pin/${id}/&data=${dataParam}`;

    for (let attempt = 0; attempt < 5; attempt++) {
        const headers = {
            "user-agent": genericUserAgent,
            "x-requested-with": "XMLHttpRequest",
            "x-pinterest-pws-handler": "www/pin/[id].js",
        };
        if (cachedSessionCookie) {
            headers.cookie = cachedSessionCookie;
        }

        const response = await fetch(url, { headers, dispatcher }).catch(() => {});
        if (!response) return;

        const body = await response.json().catch(() => null);
        const res = body?.resource_response;

        if (response.status === 200 && res?.data) {
            updateSessionCookie(response);
            return extractFromPinResourceData(res.data, id, dispatcher);
        }

        if (response.status === 404 || res?.error?.code === 11) {
            return { error: "fetch.empty" };
        }

        if (response.status === 403) {
            cachedSessionCookie = null;
            continue;
        }

        break;
    }
}

function extractImageFromGraphData(pinData) {
    let bestQuality = pinData["images_orig"];
    if (!bestQuality) {
        for (const key of Object.keys(pinData)) {
            if (!key.startsWith("images_")) continue;
            const image = pinData[key];
            const size = Math.max(image.height, image.width);
            image.size = size;

            if (!bestQuality || size > bestQuality?.size) {
                bestQuality = image;
            }
        }
    }

    const imageType = bestQuality.url?.endsWith(".gif") ? "gif" : "jpg";
    
    if (bestQuality) {
        return {
            urls: bestQuality.url,
            isPhoto: true,
            filename: `pinterest_${pinData.entityId}.${imageType}`
        }
    }
}

async function extractHLSVideoFromGraphData(pinData, dispatcher) {
    const storyPinBlocks = pinData.storyPinData?.pages?.map(page => page.blocks).flat();
    if (!storyPinBlocks) return;

    const videoBlock = storyPinBlocks.find(block => block.__typename === "StoryPinVideoBlock");
    if (!videoBlock) return;

    const videoContent = videoBlock.videoDataV2?.v_hlsv4_video_list?.vHLSV4 ?? videoBlock.videoDataV2?.videoList.vHLSV3MOBILE;
    if (!videoContent) return;

    if (videoContent.url.endsWith(".m3u8")) {
        // hls needs some special treatment to ensure the best quality gets picked
        const hlsManifest = await fetch(videoContent.url, { dispatcher }).then(r => r.ok ? r.text() : null).catch(() => null);
        if (!hlsManifest) return;
        const parsedHlsManifest = HLS.parse(hlsManifest);

        if (parsedHlsManifest.isMasterPlaylist) {
            const baseUrl = videoContent.url.slice(0, videoContent.url.lastIndexOf("/"));
            const bestVariant = parsedHlsManifest.variants
                .sort((a, b) => b.bandwidth - a.bandwidth)
                .at(0);
            
            if (!bestVariant) return;
            
            const videoUrl = `${baseUrl}/${bestVariant.uri}`;
            const audioUrl = bestVariant.audio?.length > 0 ? `${baseUrl}/${bestVariant.audio[0].uri}` : null;

            return {
                urls: audioUrl ? [videoUrl, audioUrl] : videoUrl,
                isHLS: true,
                filename: `pinterest_${pinData.entityId}.mp4`,
            }
        }
    }

    return {
        urls: videoContent.url,
        filename: `pinterest_${pinData.entityId}.mp4`,
    }
}

export async function fetchFromGraphQL(id, dispatcher) {
    const csrf = randomBytes(16).toString("hex");

    const responseData = await fetch("https://www.pinterest.com/_/graphql/", {
        body: JSON.stringify({
            // "CloseupPageQuery"
            "queryHash": "d25a92975f0946aefd4339969b52bc8224b0033f7c8c78d8a0af2425086d66ff",
            "variables": {
                "pinId": id,
                "isAuth": false,
                "isAuthDesktop": false,
                "isDesktop": true,
                "shouldPrefetchStoryPinFragment": false,
                "shouldSkipImageViewerOnPageQuery": false,
                "isUnauth": true
            }
        }),
        headers: {
            "Content-Type": "application/json",
            "Cookie": `csrftoken=${csrf}`,
            "User-Agent": genericUserAgent,
            "X-Csrftoken": csrf,
        },
        method: "POST",
        dispatcher,
    }).then(r => r.json()).catch(() => {});

    if (!responseData) return;
    if (!responseData.data && responseData.errors) return { error: "fetch.fail" };

    const pinResponse = responseData?.data?.v3GetPinQueryv2;
    if (!pinResponse || pinResponse.__typename !== "PinResponse") {
        return;
    }

    const pinData = pinResponse?.data;
    const regularMp4 = pinData?.videos?.videoUrls?.find(u => u?.endsWith(".mp4") && u.includes("/720p/"))
        ?? pinData?.videos?.videoUrls?.find(u => u?.endsWith(".mp4"));
    if (regularMp4) {
        return {
            urls: regularMp4,
            filename: `pinterest_${pinData.entityId}.mp4`,
            audioFilename: `pinterest_${pinData.entityId}_audio`,
        };
    }

    const video = await extractHLSVideoFromGraphData(pinData, dispatcher);
    if (video) return video;

    const image = extractImageFromGraphData(pinData);
    if (image) return image;
}

// todo: just use the graphql result embedded in the html: see __PWS_RELAY_REGISTER_COMPLETED_REQUEST__


export default async function(o) {
    let id = o.id;

    if (!o.id && o.shortLink) {
        const patternMatch = await resolveRedirectingURL(
            `https://api.pinterest.com/url_shortener/${o.shortLink}/redirect/`,
            o.dispatcher
        );
        id = patternMatch?.id;
    }

    if (!id) return { error: "fetch.fail" };

    if (id.includes("--")) id = id.split("--")[1];

    const pidgetsResponse = await fetchFromPidgets(id, o.dispatcher);
    if (pidgetsResponse) return pidgetsResponse;

    const resourceResponse = await fetchFromPinResource(id, o.dispatcher);
    if (resourceResponse) return resourceResponse;

    const html = await fetch(`https://www.pinterest.com/pin/${id}/`, {
        headers: { "user-agent": genericUserAgent },
        dispatcher: o.dispatcher,
    }).then(r => r.text()).catch(() => {});

    if (!html) return { error: "fetch.fail" };

    const invalidPin = html.match(notFoundRegex) && html.includes("<title></title>");

    if (invalidPin) return { error: "fetch.empty" };

    const videoLink = [...html.matchAll(videoRegex)]
                    .map(([, link]) => link)
                    .find(a => a.endsWith('.mp4'));

    if (videoLink) return {
        urls: videoLink,
        filename: `pinterest_${id}.mp4`,
        audioFilename: `pinterest_${id}_audio`
    }

    const imageLink = [...html.matchAll(imageRegex)]
                    .map(([, link]) => link)
                    .find(a => a.endsWith('.jpg') || a.endsWith('.gif'));

    const imageType = imageLink?.endsWith(".gif") ? "gif" : "jpg"

    if (imageLink) return {
        urls: imageLink,
        isPhoto: true,
        filename: `pinterest_${id}.${imageType}`
    }

    const graphResponse = await fetchFromGraphQL(id, o.dispatcher);
    if (graphResponse) return graphResponse;

    return { error: "fetch.empty" };
}
