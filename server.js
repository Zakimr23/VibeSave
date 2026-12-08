const express = require('express');
const cors = require('cors');
const path = require('path');
const os = require('os');
const fs = require('fs');
const { execFile, spawn } = require('child_process');

const app = express();
const PORT = process.env.PORT || 3456;
const DOWNLOAD_DIR = process.env.VERCEL
  ? path.join(os.tmpdir(), 'vibesave_downloads')
  : path.join(__dirname, 'downloads');

try {
  if (!fs.existsSync(DOWNLOAD_DIR)) {
    fs.mkdirSync(DOWNLOAD_DIR, { recursive: true });
  }
} catch {}

app.use(cors());
app.use(express.json());
app.use(express.static(path.join(__dirname, 'public')));

function isHttpUrl(val) {
  return typeof val === 'string' && /^https?:\/\//i.test(val.trim());
}

function detectPlatform(url) {
  const u = (url || '').toLowerCase();
  if (u.includes('music.youtube.com')) return 'ytmusic';
  if (u.includes('tiktok.com')) return 'tiktok';
  if (u.includes('spotify.com')) return 'spotify';
  if (u.includes('instagram.com')) return 'instagram';
  if (u.includes('facebook.com') || u.includes('fb.watch')) return 'facebook';
  if (u.includes('threads.net') || u.includes('threads.com')) return 'threads';
  if (u.includes('twitter.com') || u.includes('x.com')) return 'x';
  if (u.includes('youtube.com') || u.includes('youtu.be')) return 'youtube';
  if (u.includes('soundcloud.com')) return 'soundcloud';
  if (u.includes('pinterest.') || u.includes('pin.it') || u.includes('pinimg.com')) return 'pinterest';
  if (u.includes('reddit.com') || u.includes('redd.it')) return 'reddit';
  if (u.includes('twitch.tv')) return 'twitch';
  if (u.includes('bilibili.') || u.includes('b23.tv')) return 'bilibili';
  if (u.includes('capcut.com')) return 'capcut';
  if (u.includes('snackvideo.') || u.includes('sck.io')) return 'snackvideo';
  if (u.includes('vimeo.com')) return 'vimeo';
  return 'other';
}

function sanitizeFilename(name) {
  return (name || 'media_download')
    .replace(/[<>:"/\\|?*\x00-\x1F]/g, '')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 140) || 'media_download';
}

function isValidPinImage(url) {
  if (!isHttpUrl(url)) return false;
  // Filter out Pinterest static UI/gradient/logo assets
  if (/\/webapp\/|\/static\/|default_profile|favicon|logo/i.test(url)) return false;
  return true;
}

function extractPinImageUrl(item) {
  if (!item) return null;
  if (isHttpUrl(item)) return isValidPinImage(item) ? item.trim() : null;
  if (typeof item !== 'object') return null;

  const directCandidates = [
    item.images_url, item.image_url, item.image,
    item.img, item.src, item.media_url, item.original_url, item.url
  ];
  for (const c of directCandidates) {
    if (isValidPinImage(c) && !/pinterest\.com\/pin\//i.test(c)) {
      return c.trim();
    }
  }

  if (item.images && typeof item.images === 'object') {
    for (const key of ['orig', '736x', '564x', '474x', '236x']) {
      if (isValidPinImage(item.images[key]?.url)) {
        return item.images[key].url.trim();
      }
    }
  }
  return null;
}


async function searchYouTubeDirectHtml(query, limit = 8) {
  const url = `https://www.youtube.com/results?search_query=${encodeURIComponent(query)}`;
  const res = await fetch(url, {
    headers: {
      'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/138.0.0.0 Safari/537.36',
      'Accept-Language': 'en-US,en;q=0.9'
    },
    signal: AbortSignal.timeout(7000)
  });
  if (!res.ok) return [];
  const html = await res.text();
  const match = html.match(/var ytInitialData = (\{.*?\});<\/script>/);
  if (!match) return [];
  try {
    const data = JSON.parse(match[1]);
    const contents = data?.contents?.twoColumnSearchResultsRenderer?.primaryContents?.sectionListRenderer?.contents || [];
    const items = [];
    for (const sec of contents) {
      const list = sec?.itemSectionRenderer?.contents || [];
      for (const entry of list) {
        const v = entry?.videoRenderer;
        if (!v || !v.videoId) continue;
        const title = v.title?.runs?.map(r => r.text).join('') || query;
        const author = v.ownerText?.runs?.map(r => r.text).join('') || v.longBylineText?.runs?.map(r => r.text).join('') || 'YouTube';
        const duration = v.lengthText?.simpleText || '-';
        const thumbs = v.thumbnail?.thumbnails || [];
        const thumb = thumbs[thumbs.length - 1]?.url || `https://i.ytimg.com/vi/${v.videoId}/mqdefault.jpg`;
        items.push({
          type: 'video',
          platform: 'YouTube',
          title,
          author,
          duration,
          thumb,
          url: `https://www.youtube.com/watch?v=${v.videoId}`
        });
        if (items.length >= limit) return items;
      }
    }
    return items;
  } catch {
    return [];
  }
}

async function resolveSearchUrlToWatchUrl(url) {
  if (!/youtube\.com\/results\?search_query=/i.test(url)) return url;
  try {
    const u = new URL(url);
    const q = u.searchParams.get('search_query');
    if (!q) return url;
    const ytItems = await searchYouTubeDirectHtml(q, 1);
    if (ytItems.length && ytItems[0].url) return ytItems[0].url;
  } catch {}
  return url;
}

async function searchPinterestDirect(query, targetCount = 50, page = 1) {
  const sourceUrl = `/search/pins/?q=${encodeURIComponent(query)}&rs=typed`;
  const allItems = [];
  const seen = new Set();
  let bookmark = null;
  const neededTotal = page * targetCount;
  const maxRequests = Math.min(page * 2 + 2, 10);

  for (let i = 0; i < maxRequests && allItems.length < neededTotal; i++) {
    const options = { query, scope: 'pins', page_size: 50 };
    if (bookmark) options.bookmarks = [bookmark];
    const dataParam = JSON.stringify({ options, context: {} });
    const apiUrl = `https://www.pinterest.com/resource/BaseSearchResource/get/?source_url=${encodeURIComponent(sourceUrl)}&data=${encodeURIComponent(dataParam)}`;

    const res = await fetch(apiUrl, {
      headers: {
        'Accept': 'application/json, text/javascript, */*, q=0.01',
        'X-Requested-With': 'XMLHttpRequest',
        'X-Pinterest-AppState': 'active',
        'X-Pinterest-Source-Url': sourceUrl,
        'X-Pinterest-PWS-Handler': 'www/search/[scope].js',
        'Referer': `https://www.pinterest.com${sourceUrl}`,
        'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/138.0.0.0 Safari/537.36'
      },
      signal: AbortSignal.timeout(12000)
    });

    if (!res.ok) break;
    const json = await res.json();
    const resourceResponse = json?.resource_response || {};
    const results = resourceResponse?.data?.results;
    if (!Array.isArray(results) || !results.length) break;

    for (const item of results) {
      const imgUrl = extractPinImageUrl(item);
      if (imgUrl && !seen.has(imgUrl)) {
        seen.add(imgUrl);
        allItems.push({
          type: 'image',
          platform: 'Pinterest',
          title: (item.title || item.grid_title || item.description || `${query} ${allItems.length + 1}`).trim(),
          author: item.pinner?.username || item.native_creator?.username || 'pinterest',
          duration: 'Foto HD',
          url: imgUrl,
          thumb: imgUrl
        });
      }
    }

    const nextBookmark = resourceResponse?.bookmark || json?.resource?.options?.bookmarks?.[0] || null;
    if (!nextBookmark || nextBookmark === '-end-' || nextBookmark === bookmark) break;
    bookmark = nextBookmark;
  }

  const start = (page - 1) * targetCount;
  return allItems.slice(start, start + targetCount);
}

async function searchPinterestPublicApis(query, targetCount = 50, page = 1) {
  const endpoints = [
    `https://api.siputzx.my.id/api/s/pinterest?query=${encodeURIComponent(query)}`,
    `https://api.ryzendesu.vip/api/search/pinterest?query=${encodeURIComponent(query)}`
  ];
  const items = [];
  const seen = new Set();

  for (const ep of endpoints) {
    try {
      const res = await fetch(ep, {
        headers: { 'User-Agent': 'Mozilla/5.0 (Linux; Android 13) AppleWebKit/537.36 Chrome/120.0.0.0 Mobile Safari/537.36' },
        signal: AbortSignal.timeout(12000)
      });
      if (!res.ok) continue;
      const json = await res.json();
      const rawItems = Array.isArray(json?.data) ? json.data : (Array.isArray(json?.result) ? json.result : []);
      for (const item of rawItems) {
        const u = extractPinImageUrl(item);
        if (u && !seen.has(u)) {
          seen.add(u);
          items.push({
            type: 'image',
            platform: 'Pinterest',
            title: (typeof item === 'object' && (item.title || item.caption || item.grid_title)) || `${query} ${items.length + 1}`,
            author: 'pinterest',
            duration: 'Foto HD',
            url: u,
            thumb: u
          });
        }
      }
    } catch {}
  }
  const start = (page - 1) * targetCount;
  return items.slice(start, start + targetCount);
}

async function searchBingImagesFallback(query, targetCount = 50, page = 1) {
  const items = [];
  const seen = new Set();
  const baseFirst = (page - 1) * targetCount + 1;

  for (const offset of [0, 35]) {
    if (items.length >= targetCount) break;
    const first = baseFirst + offset;
    const url = `https://www.bing.com/images/async?q=${encodeURIComponent(query + ' pinterest')}&first=${first}&count=35`;
    try {
      const res = await fetch(url, {
        headers: {
          'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/138.0.0.0 Safari/537.36',
          'Accept-Language': 'id-ID,id;q=0.9,en-US;q=0.8'
        },
        signal: AbortSignal.timeout(12000)
      });
      if (!res.ok) continue;
      const html = await res.text();
      const matches = [...html.matchAll(/murl&quot;:&quot;(https?:\/\/[^&]+?)&quot;/g)];
      for (const m of matches) {
        const imgUrl = m[1].replace(/\\u002f/gi, '/');
        if (isValidPinImage(imgUrl) && !seen.has(imgUrl)) {
          seen.add(imgUrl);
          items.push({
            type: 'image',
            platform: 'Pinterest',
            title: `${query} ${baseFirst + items.length}`,
            author: 'pinterest',
            duration: 'Foto HD',
            url: imgUrl,
            thumb: imgUrl
          });
          if (items.length >= targetCount) break;
        }
      }
    } catch {}
  }
  return items;
}

async function searchPinterest(query, targetCount = 50, page = 1) {
  const seen = new Set();
  const collected = [];
  const addItems = (list) => {
    for (const it of list) {
      if (!seen.has(it.url)) {
        seen.add(it.url);
        collected.push(it);
        if (collected.length >= targetCount) break;
      }
    }
  };

  try { addItems(await searchPinterestDirect(query, targetCount, page)); } catch {}
  if (collected.length < targetCount) {
    try { addItems(await searchPinterestPublicApis(query, targetCount - collected.length, page)); } catch {}
  }
  if (collected.length < targetCount) {
    try { addItems(await searchBingImagesFallback(query, targetCount - collected.length, page)); } catch {}
  }
  return collected;
}

app.get('/api/health', (req, res) => {
  res.json({ ok: true, mode: 'web-server' });
});

app.get('/api/search', async (req, res) => {
  const { platform = 'youtube', q = '', page = '1' } = req.query;
  const query = String(q).trim();
  const pageNum = Math.max(1, parseInt(String(page), 10) || 1);
  if (!query) return res.status(400).json({ error: 'Kata kunci pencarian kosong.' });

  if (platform === 'pinterest') {
    try {
      const results = await searchPinterest(query, 50, pageNum);
      return res.json({ results, page: pageNum, hasMore: results.length > 0 });
    } catch (err) {
      return res.status(500).json({ error: 'Gagal mencari foto di Pinterest.' });
    }
  }

  async function searchHttpFallback() {
    if (platform === 'spotify') {
      // 1. Try authentic Spotify search API first
      try {
        const spRes = await fetch(`https://api.siputzx.my.id/api/s/spotify?query=${encodeURIComponent(query)}`, { signal: AbortSignal.timeout(5000) });
        if (spRes.ok) {
          const spJson = await spRes.json();
          const raw = Array.isArray(spJson?.data) ? spJson.data : (Array.isArray(spJson?.result) ? spJson.result : []);
          if (raw.length) {
            return raw.slice(0, 8).map(e => ({
              type: 'audio',
              platform: 'Spotify',
              title: String(e.title || e.name || query),
              author: String(e.artist || e.artists || e.author?.name || 'Spotify'),
              duration: String(typeof e.duration === 'object' ? (e.duration?.timestamp || '-') : (e.duration || '-')),
              thumb: e.thumbnail || e.image || e.cover || '',
              url: e.url || e.link || e.track_url || ''
            })).filter(x => x.url);
          }
        }
      } catch {}

      // 2. Fast fallback via Deezer (real album cover + artist)
      try {
        const dz = await fetch(`https://api.deezer.com/search?q=${encodeURIComponent(query)}&limit=8`, { signal: AbortSignal.timeout(5000) });
        if (dz.ok) {
          const dzJson = await dz.json();
          const tracks = Array.isArray(dzJson?.data) ? dzJson.data : [];
          if (tracks.length) {
            return tracks.map(t => {
              const sec = Number(t.duration || 0);
              const durStr = sec ? `${Math.floor(sec / 60)}:${String(sec % 60).padStart(2, '0')}` : '-';
              return {
                type: 'audio',
                platform: 'Spotify',
                title: String(t.title || query),
                author: String(t.artist?.name || 'Artist'),
                duration: durStr,
                thumb: t.album?.cover_medium || t.album?.cover || '',
                url: `https://www.youtube.com/results?search_query=${encodeURIComponent((t.artist?.name || '') + ' ' + (t.title || query) + ' audio')}`
              };
            });
          }
        }
      } catch {}

      // 3. Fallback via iTunes (real album cover + artist)
      try {
        const it = await fetch(`https://itunes.apple.com/search?term=${encodeURIComponent(query)}&media=music&limit=8`, { signal: AbortSignal.timeout(5000) });
        if (it.ok) {
          const itJson = await it.json();
          const tracks = Array.isArray(itJson?.results) ? itJson.results : [];
          if (tracks.length) {
            return tracks.map(t => {
              const sec = Math.floor(Number(t.trackTimeMillis || 0) / 1000);
              const durStr = sec ? `${Math.floor(sec / 60)}:${String(sec % 60).padStart(2, '0')}` : '-';
              return {
                type: 'audio',
                platform: 'Spotify',
                title: String(t.trackName || query),
                author: String(t.artistName || 'Artist'),
                duration: durStr,
                thumb: t.artworkUrl100 || t.artworkUrl60 || '',
                url: `https://www.youtube.com/results?search_query=${encodeURIComponent((t.artistName || '') + ' ' + (t.trackName || query) + ' audio')}`
              };
            });
          }
        }
      } catch {}
      return [];
    }

    // YouTube: direct ytInitialData parsing (real thumbnails, channels, durations, watch?v= URLs)
    const ytDirect = await searchYouTubeDirectHtml(query, 8);
    if (ytDirect.length) return ytDirect;

    const apiRes = await fetch(`https://api.siputzx.my.id/api/s/youtube?query=${encodeURIComponent(query)}`, { signal: AbortSignal.timeout(7000) });
    const json = await apiRes.json();
    const raw = Array.isArray(json?.data) ? json.data : (Array.isArray(json?.result) ? json.result : []);
    return raw.slice(0, 8).map(e => {
      const dur = typeof e.duration === 'object'
        ? (e.duration?.timestamp || e.duration?.text || '-')
        : (e.duration || e.timestamp || '-');
      const auth = typeof e.author === 'object'
        ? (e.author?.name || e.author?.title || 'Creator')
        : (e.artist || e.author || e.channel || 'Creator');
      return {
        type: 'video',
        platform: 'YouTube',
        title: String(e.title || e.name || query),
        author: String(auth),
        duration: String(dur),
        thumb: e.thumbnail || e.image || '',
        url: e.url || e.link || ''
      };
    }).filter(x => x.url);
  }

  if (process.env.VERCEL) {
    try {
      const entries = await searchHttpFallback();
      return res.json({ results: entries });
    } catch {
      return res.status(500).json({ error: 'Gagal mencari media.' });
    }
  }

  const searchQuery = platform === 'spotify' ? `ytsearch6:${query} audio` : `ytsearch6:${query}`;
  execFile('yt-dlp', ['--dump-single-json', '--flat-playlist', '--no-warnings', searchQuery], { timeout: 25000 }, async (err, stdout) => {
    if (!err && stdout) {
      try {
        const data = JSON.parse(stdout);
        const entries = (data.entries || []).slice(0, 6).map(e => ({
          type: platform === 'spotify' ? 'audio' : 'video',
          platform: platform === 'spotify' ? 'Spotify' : 'YouTube',
          title: e.title || query,
          author: e.uploader || e.channel || 'Creator',
          duration: e.duration_string || (e.duration ? `${Math.floor(e.duration / 60)}:${String(Math.floor(e.duration % 60)).padStart(2, '0')}` : '-'),
          url: e.url && e.url.startsWith('http') ? e.url : `https://www.youtube.com/watch?v=${e.id}`
        }));
        return res.json({ results: entries });
      } catch {}
    }
    try {
      const entries = await searchHttpFallback();
      return res.json({ results: entries });
    } catch {
      return res.status(500).json({ error: 'Gagal mencari media.' });
    }
  });
});

app.get('/api/image-proxy', async (req, res) => {
  const { url } = req.query;
  if (!isHttpUrl(url)) return res.status(400).send('URL tidak valid.');
  try {
    const resp = await fetch(String(url), {
      headers: {
        'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/138.0.0.0 Safari/537.36',
        'Referer': 'https://www.pinterest.com/'
      },
      signal: AbortSignal.timeout(15000)
    });
    if (!resp.ok) return res.status(502).send('Gagal memuat gambar.');
    const buf = Buffer.from(await resp.arrayBuffer());
    res.setHeader('Content-Type', resp.headers.get('content-type') || 'image/jpeg');
    res.setHeader('Cache-Control', 'public, max-age=3600');
    res.send(buf);
  } catch {
    res.status(500).send('Gagal memuat gambar.');
  }
});

app.get('/api/download-image', async (req, res) => {
  const { url, filename = 'pinterest_photo', ext = 'jpg' } = req.query;
  if (!isHttpUrl(url)) return res.status(400).send('URL gambar wajib diisi.');
  try {
    const resp = await fetch(String(url), {
      headers: {
        'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/138.0.0.0 Safari/537.36',
        'Referer': 'https://www.pinterest.com/'
      },
      signal: AbortSignal.timeout(25000)
    });
    if (!resp.ok) return res.status(502).send('Gagal mengunduh gambar.');
    const buf = Buffer.from(await resp.arrayBuffer());
    const safeBase = sanitizeFilename(String(filename));
    const safeExt = ['jpg', 'jpeg', 'png', 'webp'].includes(String(ext).toLowerCase()) ? String(ext).toLowerCase() : 'jpg';
    res.setHeader('Content-Disposition', `attachment; filename="${safeBase}.${safeExt}"`);
    res.setHeader('Content-Type', resp.headers.get('content-type') || 'image/jpeg');
    res.send(buf);
  } catch {
    res.status(500).send('Gagal mengunduh gambar.');
  }
});


async function resolveMediaHttpFallback(url, platform, format) {
  const isAudio = format.startsWith('mp3') || format === 'm4a' || format === 'flac';
  url = await resolveSearchUrlToWatchUrl(url);
  if (/youtube\.com\/watch\?v=|youtu\.be\//i.test(url) && platform === 'spotify') {
    platform = 'youtube';
  }
  if (platform === 'tiktok') {
    const r = await fetch(`https://www.tikwm.com/api/?url=${encodeURIComponent(url)}`, { signal: AbortSignal.timeout(15000) });
    const j = await r.json();
    const d = j?.data || {};
    return {
      title: d.title || 'TikTok Media',
      author: d.author?.unique_id || d.author?.nickname || 'tiktok',
      downloadUrl: isAudio ? (d.music || d.play) : (d.hdplay || d.play),
      ext: isAudio ? 'mp3' : 'mp4'
    };
  }
  const endpointsMap = {
    instagram: [
      `https://api.siputzx.my.id/api/d/igdl?url=${encodeURIComponent(url)}`,
      `https://api.ryzendesu.vip/api/downloader/igdl?url=${encodeURIComponent(url)}`
    ],
    facebook: [
      `https://api.siputzx.my.id/api/d/facebook?url=${encodeURIComponent(url)}`,
      `https://api.ryzendesu.vip/api/downloader/fbdl?url=${encodeURIComponent(url)}`
    ],
    threads: [
      `https://api.siputzx.my.id/api/d/threads?url=${encodeURIComponent(url)}`
    ],
    x: [
      `https://api.siputzx.my.id/api/d/twitter?url=${encodeURIComponent(url)}`,
      `https://api.ryzendesu.vip/api/downloader/twitter?url=${encodeURIComponent(url)}`
    ],
    spotify: [
      `https://api.siputzx.my.id/api/d/spotify?url=${encodeURIComponent(url)}`,
      `https://api.ryzendesu.vip/api/downloader/spotify?url=${encodeURIComponent(url)}`
    ],
    youtube: isAudio ? [
      `https://api.siputzx.my.id/api/d/ytmp3?url=${encodeURIComponent(url)}`,
      `https://api.ryzendesu.vip/api/downloader/ytmp3?url=${encodeURIComponent(url)}`
    ] : [
      `https://api.siputzx.my.id/api/d/ytmp4?url=${encodeURIComponent(url)}`,
      `https://api.ryzendesu.vip/api/downloader/ytmp4?url=${encodeURIComponent(url)}`
    ],
    ytmusic: [
      `https://api.siputzx.my.id/api/d/ytmp3?url=${encodeURIComponent(url)}`,
      `https://api.ryzendesu.vip/api/downloader/ytmp3?url=${encodeURIComponent(url)}`
    ]
  };
  const eps = endpointsMap[platform] || [];
  for (const ep of eps) {
    try {
      const r = await fetch(ep, { signal: AbortSignal.timeout(15000) });
      if (!r.ok) continue;
      const j = await r.json();
      const d = j?.data || j?.result || j || {};
      const first = Array.isArray(d) ? d[0] : d;
      const dl = first?.dl || first?.url || first?.download_url || first?.link || first?.hd || first?.sd || first?.mp3 || first?.mp4 || d?.dl || d?.url;
      if (dl && /^https?:\/\//i.test(dl)) {
        return {
          title: String(first?.title || d?.title || 'Media Download'),
          author: String(first?.author?.name || first?.author || d?.author || platform),
          downloadUrl: dl,
          ext: isAudio ? 'mp3' : 'mp4'
        };
      }
    } catch {}
  }
  return null;
}

app.post('/api/info', async (req, res) => {
  const { url } = req.body || {};
  if (!url) return res.status(400).json({ error: 'URL tidak boleh kosong.' });

  const platform = detectPlatform(url);

  if (platform === 'spotify') {
    return res.json({
      platform,
      title: 'Spotify Track / Playlist',
      author: 'Spotify',
      duration: '-',
      formats: ['mp3-320', 'mp3-192', 'flac', 'm4a']
    });
  }

  if (platform === 'pinterest') {
    try {
      const apiRes = await fetch(`https://api.siputzx.my.id/api/d/pinterest?url=${encodeURIComponent(url)}`, {
        signal: AbortSignal.timeout(15000)
      });
      const json = await apiRes.json();
      const d = json?.data || {};
      const mediaUrl = extractPinImageUrl(d) || d?.video || d?.url || url;
      const isVideo = /\.mp4/i.test(mediaUrl);
      return res.json({
        platform: 'Pinterest',
        type: isVideo ? 'video' : 'image',
        title: d?.title || 'Pinterest Media',
        author: 'pinterest',
        duration: isVideo ? 'Video' : 'Foto HD',
        imageUrl: isVideo ? '' : mediaUrl,
        mediaUrl
      });
    } catch {
      return res.json({
        platform: 'Pinterest',
        type: 'image',
        title: 'Pinterest Media',
        author: 'pinterest',
        duration: 'Foto HD',
        imageUrl: url,
        mediaUrl: url
      });
    }
  }

  execFile('yt-dlp', ['--dump-single-json', '--no-warnings', '--no-playlist', url], { timeout: 25000 }, async (err, stdout, stderr) => {
    if (err) {
      try {
        const fb = await resolveMediaHttpFallback(url, platform, 'mp4-1080');
        if (fb) {
          return res.json({
            platform,
            title: fb.title,
            author: fb.author,
            duration: '-'
          });
        }
      } catch {}
      return res.status(500).json({ error: 'Gagal mengambil info media. Pastikan link valid.', detail: stderr });
    }
    try {
      const info = JSON.parse(stdout);
      res.json({
        platform,
        title: info.title || 'Untitled Media',
        author: info.uploader || info.channel || info.creator || 'Creator',
        duration: info.duration_string || (info.duration ? `${Math.floor(info.duration / 60)}:${String(Math.floor(info.duration % 60)).padStart(2, '0')}` : '-'),
        thumbnail: info.thumbnail || ''
      });
    } catch {
      res.status(500).json({ error: 'Gagal memproses metadata media.' });
    }
  });
});

async function streamHttpFallbackDownload(res, url, platform, format, safeBase) {
  const fb = await resolveMediaHttpFallback(url, platform, format);
  if (!fb || !fb.downloadUrl) return false;
  const ext = format.startsWith('mp3') ? 'mp3' : (format === 'm4a' ? 'm4a' : (format === 'flac' ? 'flac' : fb.ext));
  if (process.env.VERCEL) {
    // Avoid Vercel 4.5MB serverless payload limit by returning direct CDN URL
    res.json({ directUrl: fb.downloadUrl, filename: `${safeBase}.${ext}` });
    return true;
  }
  const mediaRes = await fetch(fb.downloadUrl, { signal: AbortSignal.timeout(45000) });
  if (!mediaRes.ok) return false;
  const buf = Buffer.from(await mediaRes.arrayBuffer());
  res.setHeader('Content-Disposition', `attachment; filename="${safeBase}.${ext}"`);
  res.setHeader('Content-Type', mediaRes.headers.get('content-type') || 'application/octet-stream');
  res.send(buf);
  return true;
}

app.get('/api/download', async (req, res) => {
  const { url, format = 'mp4-1080', filename = 'media_download' } = req.query;
  if (!url) return res.status(400).send('URL wajib diisi.');

  const platform = detectPlatform(url);
  const safeBase = sanitizeFilename(filename);

  if (process.env.VERCEL) {
    try {
      const ok = await streamHttpFallbackDownload(res, String(url), platform, String(format), safeBase);
      if (ok) return;
    } catch {}
    return res.status(500).send('Gagal mengunduh media dari platform ini.');
  }
  const jobId = Date.now();
  const jobDir = path.join(DOWNLOAD_DIR, `job_${jobId}`);
  fs.mkdirSync(jobDir, { recursive: true });

  const isAudio = format.startsWith('mp3') || format === 'm4a' || format === 'flac';

  if (platform === 'spotify') {
    const audioFmt = format.startsWith('mp3') ? 'mp3' : format;
    const proc = spawn('spotdl', ['download', url, '--output', path.join(jobDir, `${safeBase}.{output-ext}`), '--format', audioFmt]);

    proc.on('close', (code) => {
      if (code !== 0) {
        fs.rmSync(jobDir, { recursive: true, force: true });
        return res.status(500).send('Gagal mengunduh dari Spotify via spotdl.');
      }
      const files = fs.readdirSync(jobDir);
      if (!files.length) {
        fs.rmSync(jobDir, { recursive: true, force: true });
        return res.status(404).send('File hasil unduhan tidak ditemukan.');
      }
      const filePath = path.join(jobDir, files[0]);
      res.download(filePath, files[0], () => {
        fs.rmSync(jobDir, { recursive: true, force: true });
      });
    });
    return;
  }

  const outTemplate = path.join(jobDir, `${safeBase}.%(ext)s`);
  const args = ['--no-warnings', '--no-playlist', '-o', outTemplate];

  if (isAudio) {
    const audioFmt = format.startsWith('mp3') ? 'mp3' : format;
    args.push('-x', '--audio-format', audioFmt);
  } else {
    const height = format === 'mp4-720' ? '720' : format === 'mp4-480' ? '480' : '1080';
    args.push('-f', `bestvideo[height<=${height}]+bestaudio/best[height<=${height}]/best`, '--merge-output-format', 'mp4');
  }
  args.push(url);

  const proc = spawn('yt-dlp', args);
  proc.on('close', (code) => {
    if (code !== 0) {
      fs.rmSync(jobDir, { recursive: true, force: true });
      return res.status(500).send('Gagal mengunduh media via yt-dlp.');
    }
    const files = fs.readdirSync(jobDir);
    if (!files.length) {
      fs.rmSync(jobDir, { recursive: true, force: true });
      return res.status(404).send('File hasil unduhan tidak ditemukan.');
    }
    const filePath = path.join(jobDir, files[0]);
    res.download(filePath, files[0], () => {
      fs.rmSync(jobDir, { recursive: true, force: true });
    });
  });
});

if (require.main === module) {
  app.listen(PORT, () => {
    console.log(`VibeSave Web berjalan di http://localhost:${PORT}`);
  });
}

module.exports = app;
