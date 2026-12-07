// ============================================================
//  mineradio-mods: 日推推荐引擎
//
//  2026-10-24 重构：
//   - 不再拿搜索历史碎片词去搜歌单/搜歌（"wa" 会召回一堆翻唱），改用真实听歌锚点
//     走网易云 simi_song；中文题材交给 B 站完整音频。
//   - 所有候选先过"能完整听完"判据：试听片段、会员曲、无版权、数字专辑、pl=0 全部不要。
//   - 接受客户端实时反馈（trashKeys / skips / history），跳过的不再推、听完整的加权。
// ============================================================

'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

function pickRandomSubset(list, maxCount) {
  if (!Array.isArray(list) || !list.length) return [];
  if (list.length <= maxCount) return list.slice();
  const copy = list.slice();
  for (let i = copy.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [copy[i], copy[j]] = [copy[j], copy[i]];
  }
  return copy.slice(0, maxCount);
}

function tasteNormalizeText(value) {
  return String(value || '').normalize('NFKC').toLowerCase()
    .replace(/[（(【\[].*?[）)】\]]/g, ' ')
    .replace(/[\s·・\-—_.,，。:：\u0027\u0022“”‘’/\\|!?！？]+/g, ' ')
    .trim();
}

function looksLikeBiliUploader(name) {
  const n = String(name || '').trim();
  if (!n) return true;
  if (/xc_|_phonk|喵喵|良方|音乐台|录音棚|影视|恒心|千江|胜音乐|THIS-|UP主|搬运|剪辑|字幕组|频道|小程|台$/i.test(n)) return true;
  if (/^(未知|unknown|佚名|群星)$/i.test(n)) return true;
  if (n.length > 18) return true;
  return false;
}

function extractRealArtist(name, currentArtist) {
  if (currentArtist && !looksLikeBiliUploader(currentArtist)) return currentArtist;
  const raw = String(name || '').trim();
  const dashMatch = raw.match(/^([^\-–—【《]{1,15})\s*[-–—]\s*(.+)$/);
  if (dashMatch) {
    const candidate = dashMatch[1].trim();
    if (candidate && !looksLikeBiliUploader(candidate) && candidate.length <= 15) {
      return candidate;
    }
  }
  return '';
}

function cleanTasteQuery(raw) {
  let text = String(raw || '').trim();
  if (!text) return '';

  // 1. 如果有书名号《...》，优先提取
  const bookQuoted = text.match(/《([^》]{1,60})》/);
  if (bookQuoted && bookQuoted[1].trim()) {
    const after = text.slice(bookQuoted.index + bookQuoted[0].length).replace(/^[^\w\u4e00-\u9fff]+/, ' ').trim();
    text = bookQuoted[1].trim() + (after ? ' ' + after : '');
  } else {
    // 2. 如果没有《》，但有“...”或「...」或"..."
    const quoted = text.match(/[\u201c\u0022\u300c]([^\u201d\u0022\u300d]{1,60})[\u201d\u0022\u300d]/);
    if (quoted && quoted[1].trim()) {
      text = quoted[1].trim();
    }
  }

  // 3. 去掉开头的【...】如果后面还有有效歌名/内容
  const bracketMatch = text.match(/^【([^】]+)】\s*(.+)$/);
  if (bracketMatch) {
    const inside = bracketMatch[1];
    const rest = bracketMatch[2];
    if (/合集|歌单|精选|系列/.test(inside)) {
      const tagCore = inside.replace(/合集|歌单|精选|系列/g, '').trim();
      text = (tagCore ? tagCore + ' ' : '') + rest;
    } else {
      text = rest;
    }
  }

  // 4. 清理表情、各种合集长描述与口水营销词
  text = text
    .replace(/[“”\u0027\u0022‘’]/g, '')
    .replace(/[⚡🔥✨🎧💥🎵]/g, ' ')
    .replace(/一口气听完\d*首?|精选\d*首?|\d+小时轮番轰炸|全网爆火|听到爽爆|爽爆|震撼全景声|单曲循环|死去的回忆开始攻击我/gi, ' ')
    .replace(/全收集\s*\d+\s*首|合集\s*\d+\s*首|百万级录音棚听|高音质|无损|完整版|官方版|超清|4K|Hi-?Res|双音轨|KTV版|国语|伴奏|0\.\d+降调/gi, ' ')
    .replace(/合集\s*\d*\s*首?|全收集\s*\d*\s*首?/gi, ' ')
    .replace(/[|｜].*$/, ' ')
    .replace(/[(\[（【][^)\]）】]*(合集|串烧|小时|轮番轰炸|精选)[^)\]）】]*[)\]）】]/g, ' ')
    .replace(/，?都是近期.*|，?直接听到.*|，?近期全网.*|[()（）]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();

  // 5. 常见UP主/作者后缀剥离
  text = text.replace(/\s*(小程xc_phonk|龍龍喵喵|心动音乐台|忆音的恒心呀|THIS-FEELINGS|XSMusic昕胜音乐|千江有水_)$/i, '').trim();

  // 6. 如果包含类似 "刀酱 - 5:20AM" 的结构，提取歌名或歌手
  const dashMatch = text.match(/^([^-–—]+)\s*[-–—]\s*(.+)$/);
  if (dashMatch) {
    text = dashMatch[2].trim() || text;
  }

  // 7. 相邻重复单词去重（如 "巴西FUNK 巴西FUNK" -> "巴西FUNK"）
  const parts = text.split(/\s+/);
  const deduped = [];
  parts.forEach(p => {
    if (!deduped.length || deduped[deduped.length - 1].toLowerCase() !== p.toLowerCase()) {
      deduped.push(p);
    }
  });
  text = deduped.join(' ');

  return text.length > 48 ? text.slice(0, 48).trim() : text;
}

function tasteKeywordLooksUseful(raw) {
  const text = String(raw || '').trim().replace(/\s+/g, ' ');
  if (!text || text.length > 60) return false;
  if (/^(undefined|null|nan|test\d*)$/i.test(text)) return false;
  // 剔除输入法未上屏拼音（如 xiong'chu'mo, fonkhe'ji, ge'qv 等）
  if (/[\u0027\u2019]/.test(text)) return false;
  if (/^[a-z0-9]+$/i.test(text) && text.length > 6 && !/^(funk|phonk|brazil|tiktok|remix|lofi|rock|jazz|pop|edm)$/i.test(text)) {
    if (/[aeiou]{3,}|[^aeiou]{4,}/i.test(text)) return false;
  }
  if (/^[\x00-\x7F]+$/.test(text) && text.replace(/[^a-z0-9]/gi, '').length < 3) return false;
  if (/^[^\w\u4e00-\u9fff]+$/.test(text)) return false;
  return true;
}

function normalizeTasteKeywordList(list) {
  const out = [];
  const seen = new Set();
  (Array.isArray(list) ? list : []).forEach(raw => {
    const text = String(raw || '').trim().replace(/\s+/g, ' ');
    if (!tasteKeywordLooksUseful(text)) return;
    const key = text.toLowerCase();
    if (seen.has(key)) return;
    seen.add(key);
    out.push(text);
  });
  const compactKey = value => tasteNormalizeText(value).replace(/\s+/g, '');
  return out
    .sort((a, b) => compactKey(b).length - compactKey(a).length)
    .filter((item, index, arr) => !arr.some((other, otherIndex) =>
      otherIndex !== index && compactKey(other).length > compactKey(item).length &&
      compactKey(other).startsWith(compactKey(item))))
    .slice(0, 8);
}

function tasteTitleKey(song) {
  if (!song) return '';
  return tasteNormalizeText(String(song.name || '') + ' ' + String(song.artist || '')).replace(/\s+/g, '');
}

function tasteArtistKey(song) {
  const raw = String(song && song.artist || '');
  const primary = raw.split(/\s*[\/,|&、]\s*/)[0] || raw;
  return tasteNormalizeText(primary);
}

function tasteAllArtistKeys(song) {
  const raw = String(song && song.artist || '');
  return raw.split(/\s*[\/,|&、]\s*|\s+feat\.?\s+|\s+ft\.?\s+/i)
    .map(a => tasteNormalizeText(a))
    .filter(Boolean);
}

function recommendationNoisePenalty(song, tasteText) {
  tasteText = String(tasteText || '').toLowerCase();
  const text = String(song && song.name || '').toLowerCase();
  const artist = String(song && song.artist || '').toLowerCase();
  let penalty = 0;
  if (/翻唱|cover|翻自/.test(text) && !/翻唱|cover/.test(tasteText)) penalty += 26;
  if (/伴奏|karaoke|instrumental|纯音乐/.test(text) && !/伴奏|纯音乐|instrumental/.test(tasteText)) penalty += 32;
  if (/\blive\b|现场/.test(text) && !/live|现场/.test(tasteText)) penalty += 12;
  // DJ / 土嗨 / 慢摇 / 车载 / 夜店 / 混音：如果用户历史没有显式包含 dj/慢摇，给予重罚排除
  const isDjArtist = /(^|[\s\/·])(dj|dj\b)[\u4e00-\u9fff\w]*/i.test(artist);
  const isDjTitle = /dj版|慢摇|车载|电音版|土嗨|夜店|喊麦|加速版|降调|升调|消音伴奏|纯伴奏|变速|倍速/i.test(text);
  if ((isDjArtist || isDjTitle) && !/dj|串烧|慢摇|mix/i.test(tasteText)) {
    penalty += isDjArtist ? 75 : 55;
  } else if (/\bdj\b|remix|混音/.test(text) && !/dj|串烧|mix/.test(tasteText)) {
    penalty += 15;
  }
  if (/铃声|彩铃|试听|片段|教学|讲解|reaction|开箱|评测/i.test(text)) penalty += 50;
  return penalty;
}

function recommendationWithTimeout(promise, ms, label) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(label || 'RECOMMENDATION_TIMEOUT')), ms);
    Promise.resolve(promise).then(value => {
      clearTimeout(timer);
      resolve(value);
    }, error => {
      clearTimeout(timer);
      reject(error);
    });
  });
}

async function recommendationWithRetry(taskFactory, ms, label) {
  let lastError = null;
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      return await recommendationWithTimeout(taskFactory(), ms, label);
    } catch (error) {
      lastError = error;
      if (attempt === 0) await new Promise(resolve => setTimeout(resolve, 350));
    }
  }
  throw lastError;
}

function recommendationBiliCore(keyword) {
  return String(keyword || '')
    .replace(/b\s*'?\s*g\s*'?\s*m/gi, ' ')
    .replace(/dj\s*大?串烧|大?串烧|bgm|合集|音乐|歌曲|主题曲|片头|片尾|完整版|高音质|无损|降调|加速|dj版?/gi, ' ')
    .replace(/[^\w\u4e00-\u9fff]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim() || String(keyword || '').trim();
}

function recommendationBiliLooksRelevant(song, core) {
  const tokens = String(core || '').split(/\s+/).filter(token => token.length >= 2);
  if (!tokens.length) return true;
  const text = [
    song && song.name,
    song && song.artist,
    song && song.categoryName,
    Array.isArray(song && song.tags) ? song.tags.join(' ') : '',
  ].join(' ').toLowerCase();
  return tokens.some(token => text.includes(token.toLowerCase()));
}

function recommendationBiliMusicLike(song) {
  const duration = Number(song && song.duration) || 0;
  if (duration && duration < 45) return false;
  if (duration > 7200) return false;
  const playCount = Number(song && song.playCount) || 0;
  // 质量门槛：播放量低于 3000 的冷门/录音/无质量保证视频直接淘汰
  if (playCount > 0 && playCount < 3000) return false;
  const title = String(song && song.name || '');
  const category = String(song && song.categoryName || '');
  // 排除杂谈、测评、教程、分期、倍速整活、Reaction、搞笑挑战等干扰项
  if (/讲解|解说|杂谈|吐槽|测评|教程|教学|第[一二三四五六七八九十\d]+期|第[一二三四五六七八九十\d]+弹|倍速|从快.*到慢|从慢.*到快|慢速|reaction|开箱|评测|挑战/i.test(title)) return false;
  return song && song.musicCategory === true ||
    /完整|纯享|原声|主题曲|歌曲|纯音乐|无损|hi-?res|合集|串烧|bgm|音乐|翻唱|演奏|live|现场/i.test(title) ||
    /音乐|MV|翻唱|演奏|现场|歌曲|纯享|古风|国风/.test(category);
}

function recommendationBiliScorePenalty(song) {
  const duration = Number(song && song.duration) || 0;
  const playCount = Number(song && song.playCount) || 0;
  let penalty = 0;
  if (duration > 3600) penalty += Math.min(30, 10 + (duration - 3600) / 600);
  if (duration && duration < 90) penalty += 10;
  if (song && song.isCompilation) penalty += 6;

  // 播放量与热度质量阶梯奖励/惩罚（大众耳朵质检）
  if (playCount >= 500000) {
    penalty -= 24; // 几十万以上播放的真正大热门，大幅优先
  } else if (playCount >= 100000) {
    penalty -= 14; // 十万级以上优质曲目，优先
  } else if (playCount >= 30000) {
    penalty -= 6;
  } else if (playCount > 0 && playCount < 10000) {
    penalty += 15; // 播放量偏低的边缘视频，压后
  }
  return penalty;
}

function recommendationAnchorSignature(anchor) {
  const title = String(anchor && anchor.name || '');
  const quoted = title.match(/《([^》]{2,50})》/);
  const songName = quoted ? tasteNormalizeText(quoted[1]) : '';
  const artistHint = quoted
    ? tasteNormalizeText(title.slice(quoted.index + quoted[0].length))
    : '';
  const duration = Number(anchor && (anchor.duration || (anchor.raw && anchor.raw.duration))) || 0;
  const isCompilation = /合集|串烧|全收集|首/.test(title) || duration > 600;
  return { songName, artistHint, duration, isCompilation };
}

function recommendationBiliDuplicatesAnchor(song, signatures) {
  if (!song || !Array.isArray(signatures) || !signatures.length) return false;
  const haystack = tasteNormalizeText(String(song.name || '') + ' ' + (Array.isArray(song.tags) ? song.tags.join(' ') : ''));
  const duration = Number(song.duration) || 0;
  return signatures.some(signature => {
    if (!signature.songName || signature.isCompilation) return false;
    if (!haystack.includes(signature.songName)) return false;
    const artistTokens = signature.artistHint.split(/\s+/).filter(token => token.length >= 3);
    if (artistTokens.length && !artistTokens.some(token => haystack.includes(token))) return false;
    if (signature.duration && duration &&
        Math.abs(duration - signature.duration) > Math.max(40, signature.duration * 0.25)) return false;
    return true;
  });
}

function modSongProviderKey(song) {
  const raw = String((song && (song.provider || song.source || song.type)) || '').toLowerCase();
  if (raw === 'podcast' || raw === 'local' || raw === 'bilibili' || raw === 'internetarchive' ||
      raw === 'radioparadise') return raw;
  return 'netease';
}

function ncmSongIsFullyPlayable(song, ctx) {
  ctx = ctx || {};
  if (!song) return false;
  if (song.trial === true || song.preview === true || song.freeTrialInfo) return false;
  const provider = modSongProviderKey(song);
  if (provider !== 'netease') return true;
  if (song.localUrl || song.localKey || song.type === 'local' || song.source === 'local') return true;
  if (song.privilege && typeof song.privilege === 'object') {
    if (Number(song.privilege.st) < 0) return false;
    if (Number(song.privilege.pl) === 0) return false;
  }
  if (song.noCopyrightRcmd) return false;
  const fee = Number(song.fee) || 0;
  if (fee === 4) return false;
  if (fee === 1 && !ctx.neteaseVip) return false;
  if (song.playable === false) return false;
  return true;
}

function filterNcmFullyPlayableSongs(songs, ctx) {
  return (Array.isArray(songs) ? songs : []).filter(song => ncmSongIsFullyPlayable(song, ctx));
}

function extractTasteSeeds(clientSeeds) {
  const seeds = {
    keywords: [],
    artists: [],
    anchorSongs: [],
    heardSongs: [],
    history: [],
    trashKeys: [],
    skipKeys: [],
    skipArtists: {},
  };

  if (clientSeeds && typeof clientSeeds === 'object') {
    if (Array.isArray(clientSeeds.keywords)) {
      clientSeeds.keywords.forEach(k => { if (k && typeof k === 'string') seeds.keywords.push(k.trim()); });
    }
    if (Array.isArray(clientSeeds.artists)) {
      clientSeeds.artists.forEach(a => { if (a && typeof a === 'string') seeds.artists.push(a.trim()); });
    }
    if (Array.isArray(clientSeeds.anchorSongs)) {
      seeds.anchorSongs = clientSeeds.anchorSongs.filter(s => s && s.name);
    }
    if (Array.isArray(clientSeeds.history)) {
      seeds.history = clientSeeds.history.filter(item => item && item.name).slice(0, 40);
      seeds.history.forEach(item => seeds.heardSongs.push({ name: item.name, artist: item.artist }));
    }
    if (Array.isArray(clientSeeds.trashKeys)) {
      clientSeeds.trashKeys.forEach(key => {
        if (key) seeds.trashKeys.push(String(key));
      });
    }
    if (Array.isArray(clientSeeds.skips)) {
      clientSeeds.skips.forEach(item => {
        if (!item) return;
        const skillKey = item.key || tasteTitleKey({ name: item.name, artist: item.artist });
        if (skillKey) seeds.skipKeys.push(String(skillKey));
        const artist = String(item.artist || '').split(/\s*\/\s*|\s*,\s*/)[0].trim();
        const artistKey = artist ? tasteArtistKey({ artist }) : '';
        if (artistKey) seeds.skipArtists[artistKey] = (Number(seeds.skipArtists[artistKey]) || 0) + (Number(item.count) || 1);
      });
    }
  }

  try {
    const archivePath = path.join(process.env.APPDATA || (os.homedir() + '/AppData/Roaming'), 'Mineradio', 'mineradio-danger-archive.json');
    if (fs.existsSync(archivePath)) {
      const archiveData = JSON.parse(fs.readFileSync(archivePath, 'utf8'));
      if (archiveData && Array.isArray(archiveData.archives)) {
        const songMap = new Map();
        const artistMap = new Map();
        const archiveKeywords = [];

        for (const arc of archiveData.archives) {
          const searchStr = arc.state && arc.state['mineradio-search-history'];
          if (searchStr) {
            try {
              const sh = JSON.parse(searchStr);
              const items = Array.isArray(sh.items) ? sh.items : (Array.isArray(sh) ? sh : []);
              items.forEach(q => archiveKeywords.push(q));
            } catch (_) {}
          }
          const statsStr = arc.state && arc.state['mineradio-listen-stats-v1'];
          if (statsStr) {
            try {
              const stats = JSON.parse(statsStr);
              if (stats.songs) {
                Object.values(stats.songs).forEach(s => {
                  if (!s || !s.name) return;
                  const key = tasteTitleKey(s);
                  const existing = songMap.get(key);
                  const plays = Number(s.plays) || 0;
                  const ms = Number(s.listenMs) || 0;
                  if (!existing || plays > existing.plays) {
                    songMap.set(key, { name: s.name, artist: s.artist, plays, listenMs: ms, raw: s });
                  }
                  seeds.heardSongs.push({ name: s.name, artist: s.artist });
                  // 尝试从歌名中还原真实的音乐人名字（如 "刀酱 - 5:20AM" -> "刀酱"）
                  const realArtist = extractRealArtist(s.name, s.artist);
                  if (realArtist) {
                    artistMap.set(realArtist, (artistMap.get(realArtist) || 0) + Number(s.plays || 1));
                  }
                });
              }
              if (stats.artists) {
                Object.values(stats.artists).forEach(a => {
                  if (!a || !a.name) return;
                  // 过滤 B 站纯视频 UP 主/搬运号/音效频道，避免把非歌手塞进网易云搜索
                  if (looksLikeBiliUploader(a.name)) return;
                  artistMap.set(a.name, (artistMap.get(a.name) || 0) + Number(a.plays || 1));
                });
              }
            } catch (_) {}
          }
        }

        const quality = item => (Number(item.plays) || 0) +
          (Number(item.raw && item.raw.completed) || 0) * 2 +
          (Number(item.listenMs) || 0) / 60000;
        const sortedSongs = Array.from(songMap.values()).sort((a, b) => quality(b) - quality(a));
        if (!seeds.anchorSongs.length) seeds.anchorSongs = sortedSongs.slice(0, 10);
        seeds.keywords.push.apply(seeds.keywords, archiveKeywords);
        if (!seeds.artists.length) {
          seeds.artists = Array.from(artistMap.entries()).sort((a, b) => b[1] - a[1]).map(e => e[0]).slice(0, 8);
        }
      }
    }
  } catch (e) {
    console.warn('[mods:recommend] 读取品味存档失败：' + (e && e.message || e));
  }

  if (!seeds.anchorSongs.length && seeds.history.length) {
    seeds.anchorSongs = seeds.history.slice(0, 10).map(item => ({
      name: item.name,
      artist: item.artist,
      plays: 1,
      listenMs: Number(item.listenMs) || 0,
      raw: item.raw || item,
    }));
  }

  seeds.keywords = normalizeTasteKeywordList(seeds.keywords);
  seeds.artists = Array.from(new Set((seeds.artists || [])
    .map(a => String(a || '').trim())
    .filter(a => a && !/未知|unknown|未知歌手/i.test(a))))
    .slice(0, 8);
  seeds.anchorSongs = seeds.anchorSongs
    .slice()
    .sort((a, b) => {
      const qa = (Number(a.plays) || 0) + (Number(a.raw && a.raw.completed) || 0) * 2 + (Number(a.listenMs) || 0) / 60000;
      const qb = (Number(b.plays) || 0) + (Number(b.raw && b.raw.completed) || 0) * 2 + (Number(b.listenMs) || 0) / 60000;
      return qb - qa;
    })
    .slice(0, 8);
  seeds.anchorSongs.forEach(a => seeds.heardSongs.push({ name: a.name, artist: a.artist }));
  seeds.trashKeys = Array.from(new Set(seeds.trashKeys.filter(Boolean)));
  seeds.skipKeys = Array.from(new Set(seeds.skipKeys.filter(Boolean)));
  return seeds;
}

async function fetchTasteAnchoredNcmRecommendations(ncmApi, limit = 24, clientSeeds = null, options = {}) {
  const seeds = extractTasteSeeds(clientSeeds);
  const ctx = options.ctx || {};
  const mapNcmSong = options.mapNcmSong;
  const biliApi = options.biliApi || null;
  const biliCookie = options.biliCookie || '';
  const cloudsearchApi = ncmApi.cloudsearch || ncmApi.search;
  const simiSongApi = ncmApi.simi_song || ncmApi['simi_' + 'song'];
  const trashKeys = new Set(seeds.trashKeys);
  const skipKeys = new Set(seeds.skipKeys);
  const skipArtists = new Map(Object.entries(seeds.skipArtists || {}));
  const heardKeys = new Set((seeds.heardSongs || []).map(tasteTitleKey).filter(Boolean));
  const seenKeys = new Set();
  const seenIds = new Set();
  const tasteText = [
    seeds.keywords.join(' '),
    seeds.artists.join(' '),
    seeds.anchorSongs.map(a => a.name).join(' '),
  ].join(' ').toLowerCase();

  async function searchNcm(keyword, pageLimit) {
    if (typeof cloudsearchApi !== 'function' || typeof mapNcmSong !== 'function') return [];
    try {
      const res = await recommendationWithRetry(
        () => cloudsearchApi({ keywords: keyword, type: 1, limit: pageLimit || 8, timestamp: Date.now() }),
        5500, 'NCM_SEARCH_TIMEOUT'
      );
      const body = res.body || res || {};
      const raw = (body.result && body.result.songs) || body.songs || [];
      return raw.map(mapNcmSong).filter(song => song && song.id);
    } catch (_) {
      return [];
    }
  }

  async function resolveNeteaseAnchorId(anchor) {
    const raw = anchor.raw || {};
    const provider = String(raw.provider || raw.sourceKey || anchor.provider || '').toLowerCase();
    const directId = raw.id || anchor.id;
    if (provider === 'netease' && /^\d+$/.test(String(directId || ''))) return String(directId);
    const query = cleanTasteQuery(anchor.name || raw.name);
    if (!query) return '';
    const targetName = tasteNormalizeText(query);
    const targetArtist = tasteNormalizeText(anchor.artist || '');
    // 如果是 B 站 UP 主或没有确切知名歌手，且歌名只是短纯英文单词（如 free/golden/stay/one 等），
    // 在网易云搜此类单词必定匹配到八竿子打不着的老歌，直接跳过网易云，交给 B 站处理
    if (/^[a-z0-9\s]{1,7}$/i.test(query.trim()) && (!targetArtist || looksLikeBiliUploader(anchor.artist))) return '';
    const found = await searchNcm(query, 8);
    const targetDuration = Number(anchor.duration || raw.duration || 0) || 0;
    const targetTokens = targetName.split(/\s+/).filter(token => token.length >= 3);
    let best = null;
    found.forEach(song => {
      const name = tasteNormalizeText(song.name);
      const artist = tasteNormalizeText(song.artist);
      const haystack = name + ' ' + artist;
      let score = 0;
      if (name === targetName) score += 70;
      else if (name.includes(targetName) || targetName.includes(name)) score += 24;
      if (targetArtist && artist.includes(targetArtist)) score += 25;
      let tokenHits = 0;
      targetTokens.forEach(token => { if (haystack.includes(token)) tokenHits += 1; });
      score += tokenHits * 9;
      if (targetDuration && song.duration && Math.abs(song.duration - targetDuration) <= 8000) score += 10;
      if (/翻唱|cover|伴奏|karaoke|纯音乐|instrumental|dj|慢摇/i.test(name)) score -= 25;
      if (/(^|[\s\/·])(DJ|dj)[\u4e00-\u9fff\w]*/i.test(artist)) score -= 35;
      if (!best || score > best.score) best = { song, score };
    });
    return best && best.score >= 40 ? String(best.song.id) : '';
  }

  const similarLane = [];
  const artistLane = [];
  const biliLane = [];
  const fallbackLane = [];

  const anchorsForSimi = pickRandomSubset(seeds.anchorSongs, 5);
  await Promise.allSettled(anchorsForSimi.map(async (anchor, anchorIndex) => {
    try {
      if (typeof simiSongApi !== 'function') return;
      const anchorId = await resolveNeteaseAnchorId(anchor);
      if (!anchorId) return;
      const res = await recommendationWithRetry(
        () => simiSongApi({ id: anchorId, limit: 15, timestamp: Date.now() }),
        6500, 'NCM_SIMI_TIMEOUT'
      );
      const body = res.body || res || {};
      const list = (body.songs || []).map(mapNcmSong).filter(song => song && song.id);
      const anchorLabel = cleanTasteQuery(anchor.name) || anchor.name;
      const anchorQuality = (Number(anchor.plays) || 0) +
        (Number(anchor.raw && anchor.raw.completed) || 0) * 2 +
        (Number(anchor.listenMs) || 0) / 60000;
      list.forEach((song, index) => {
        const jitter = Math.floor(Math.random() * 8) - 4;
        similarLane.push({
          song,
          reason: '因为你常听《' + anchorLabel + '》',
          tag: '相似推荐',
          score: 128 - anchorIndex * 6 - index * 3 + Math.min(12, anchorQuality) - recommendationNoisePenalty(song, tasteText) + jitter,
        });
      });
    } catch (_) {}
  }));

  const rotatedArtists = pickRandomSubset(seeds.artists, 3);
  await Promise.allSettled(rotatedArtists.map(async (artist, artistIndex) => {
    try {
      const found = await searchNcm(artist, 8);
      const normArtist = tasteNormalizeText(artist);
      found.forEach((song, index) => {
        if (!normArtist || !tasteNormalizeText(song.artist).includes(normArtist)) return;
        const jitter = Math.floor(Math.random() * 6) - 3;
        artistLane.push({
          song,
          reason: '因为你常听 ' + artist,
          tag: '同歌手',
          score: 96 - artistIndex * 5 - index * 3 - recommendationNoisePenalty(song, tasteText) + jitter,
        });
      });
    } catch (_) {}
  }));

  const derivedArtistCounts = new Map();
  similarLane.forEach(item => {
    String(item.song && item.song.artist || '').split(/\s*[\/,|&、]\s*/).forEach(name => {
      const key = name.trim();
      if (!key || /未知|unknown/i.test(key) || /(^|[\s\/·])(DJ|dj)[\u4e00-\u9fff\w]*/i.test(key)) return;
      derivedArtistCounts.set(key, (derivedArtistCounts.get(key) || 0) + 1);
    });
  });
  const seedArtistKeys = new Set(seeds.artists.map(artist => tasteNormalizeText(artist)));
  const derivedArtists = Array.from(derivedArtistCounts.entries())
    .filter(([name]) => !seedArtistKeys.has(tasteNormalizeText(name)))
    .sort((a, b) => b[1] - a[1])
    .map(entry => entry[0])
    .slice(0, 4);
  const rotatedDerivedArtists = pickRandomSubset(derivedArtists, 2);
  await Promise.allSettled(rotatedDerivedArtists.map(async (artist, artistIndex) => {
    try {
      const found = await searchNcm(artist, 6);
      const normArtist = tasteNormalizeText(artist);
      found.forEach((song, index) => {
        if (!normArtist || !tasteNormalizeText(song.artist).includes(normArtist)) return;
        const jitter = Math.floor(Math.random() * 6) - 3;
        artistLane.push({
          song,
          reason: '和你常听的歌同风格：' + artist,
          tag: '同风格歌手',
          score: 84 - artistIndex * 4 - index * 3 - recommendationNoisePenalty(song, tasteText) + jitter,
        });
      });
    } catch (_) {}
  }));

  const anchorSignatures = seeds.anchorSongs.map(recommendationAnchorSignature);
  const seenBiliAnchorCores = new Set();
  const biliAnchorQueries = seeds.anchorSongs
    .map(anchor => ({ anchor, query: recommendationBiliCore(cleanTasteQuery(anchor.name)) }))
    .filter(item => {
      if (!item.query || item.query.length < 2) return false;
      const coreKey = tasteNormalizeText(item.query);
      if (!coreKey || seenBiliAnchorCores.has(coreKey)) return false;
      seenBiliAnchorCores.add(coreKey);
      return true;
    });
  const rotatedBiliAnchorQueries = pickRandomSubset(biliAnchorQueries, 4);

  const biliSearch = async (query, label) => {
    if (!biliApi || typeof biliApi.handleBiliSearch !== 'function') return [];
    try {
      const result = await recommendationWithTimeout(
        biliApi.handleBiliSearch(query, 15, biliCookie, 0),
        7000, label || 'BILI_RECOMMEND_TIMEOUT'
      );
      const rawSongs = (result && result.songs) || [];
      // 优先按播放量降序排序，确保挑出来的是全网公认的高品质热门，而不是几百播放的低质杂音
      return rawSongs.slice().sort((a, b) => (Number(b.playCount) || 0) - (Number(a.playCount) || 0));
    } catch (_) {
      return [];
    }
  };

  await Promise.allSettled(rotatedBiliAnchorQueries.map(async (item, anchorIndex) => {
    const songs = await biliSearch(item.query, 'BILI_ANCHOR_TIMEOUT');
    const candidates = songs.filter(song => {
      if (!song || !song.bvid) return false;
      if (!recommendationBiliMusicLike(song)) return false;
      if (!recommendationBiliLooksRelevant(song, item.query)) return false;
      if (recommendationBiliDuplicatesAnchor(song, anchorSignatures)) return false;
      return true;
    });
    // 从前 6 个优质候选里随机挑选 2 个，打破永远是第 1、2 首的死锁
    const pool = candidates.slice(0, 6);
    const chosen = pickRandomSubset(pool, 2);
    chosen.forEach((song, idx) => {
      const anchorLabel = cleanTasteQuery(item.anchor.name) || item.anchor.name;
      const jitter = Math.floor(Math.random() * 6) - 3;
      biliLane.push({
        song,
        reason: '因为你常听《' + anchorLabel + '》，B 站上这些能完整听完',
        tag: song.isCompilation ? 'B 站合集' : 'B 站完整版',
        score: 150 - anchorIndex * 6 - idx * 3 - recommendationBiliScorePenalty(song) + jitter,
      });
    });
  }));

  const seenKeywordCores = new Set(Array.from(seenBiliAnchorCores));
  const biliKeywords = seeds.keywords
    .filter(keyword => /[\u4e00-\u9fff]/.test(keyword))
    .map(keyword => ({ keyword, core: recommendationBiliCore(keyword) }))
    .filter(item => {
      const coreKey = tasteNormalizeText(item.core);
      if (!item.core || !coreKey || seenKeywordCores.has(coreKey)) return false;
      seenKeywordCores.add(coreKey);
      return true;
    });
  const rotatedBiliKeywords = pickRandomSubset(biliKeywords, 2);

  await Promise.allSettled(rotatedBiliKeywords.map(async (item, keywordIndex) => {
    const songs = await biliSearch(item.core, 'BILI_KEYWORD_TIMEOUT');
    const candidates = songs.filter(song => {
      if (!song || !song.bvid) return false;
      if (!recommendationBiliMusicLike(song)) return false;
      if (!recommendationBiliLooksRelevant(song, item.core)) return false;
      return true;
    });
    const pool = candidates.slice(0, 6);
    const chosen = pickRandomSubset(pool, 2);
    chosen.forEach((song, idx) => {
      const jitter = Math.floor(Math.random() * 6) - 3;
      biliLane.push({
        song,
        reason: '你常搜「' + item.keyword + '」，这条 B 站音频能完整听完',
        tag: song.isCompilation ? 'B 站合集' : 'B 站完整版',
        score: 96 - keywordIndex * 5 - idx * 3 - recommendationBiliScorePenalty(song) + jitter,
      });
    });
  }));

  let fallbackLoaded = false;
  async function loadFallbackLane() {
    if (fallbackLoaded) return;
    fallbackLoaded = true;
    if (biliApi && typeof biliApi.handleBiliSearch === 'function') {
      try {
        const topBili = await biliSearch('精选热门歌曲 完整版', 'BILI_HOT_FALLBACK');
        topBili.slice(0, 15).forEach((song, index) => {
          if (!song || !song.bvid || !recommendationBiliMusicLike(song)) return;
          fallbackLane.push({
            song,
            reason: '全网高播放量热门好歌',
            tag: '热门金曲',
            score: 70 - index * 2 - recommendationBiliScorePenalty(song),
          });
        });
      } catch (_) {}
    }
    if (!ncmApi.playlist_track_all) return;
    try {
      const tr = await recommendationWithTimeout(
        ncmApi.playlist_track_all({ id: 19723756, limit: 40, timestamp: Date.now() }),
        6000, 'NCM_TOPLIST_TIMEOUT'
      );
      const body = tr.body || tr || {};
      const raw = body.songs || body.tracks || [];
      raw.map(mapNcmSong).filter(Boolean).forEach((song, index) => {
        fallbackLane.push({
          song,
          reason: '官方飙升榜里能完整听的曲目',
          tag: '热门补充',
          score: 45 - index,
        });
      });
    } catch (_) {}
  }

  const pickedArtistCounts = Object.create(null);
  function takeLane(lane, quota, minScore = 0) {
    const out = [];
    (Array.isArray(lane) ? lane : [])
      .slice()
      .sort((a, b) => b.score - a.score)
      .forEach(item => {
        if (out.length >= quota) return;
        if (item.score < minScore) return;
        const song = item.song;
        if (!song || !song.id) return;
        if (!ncmSongIsFullyPlayable(song, ctx)) return;
        const idKey = String(song.id);
        const titleKey = tasteTitleKey(song);
        if (!titleKey || seenIds.has(idKey) || seenKeys.has(titleKey) || heardKeys.has(titleKey)) return;
        if (trashKeys.has(titleKey) || skipKeys.has(titleKey)) return;
        const artistKeys = tasteAllArtistKeys(song);
        // 任何一位参与歌手（含合作歌手/混音DJ）整条日推最多 2 首，避免一路 simi 塞成同一个人的歌单
        if (artistKeys.some(k => (pickedArtistCounts[k] || 0) >= 2)) return;
        const skipPenalty = artistKeys.length
          ? Math.min(30, Math.max(...artistKeys.map(k => (skipArtists.get(k) || 0) * 6)))
          : 0;
        if (item.score - skipPenalty < 0) return;
        artistKeys.forEach(k => {
          pickedArtistCounts[k] = (pickedArtistCounts[k] || 0) + 1;
        });
        seenIds.add(idKey);
        seenKeys.add(titleKey);
        song.feedReason = item.reason;
        song.reasonTag = item.tag;
        out.push(song);
      });
    return out;
  }

  // 当用户未登录网易云或主要听 B 站时，B 站高质量完整音频才是真正的宝藏池，
  // 大幅提升 B 站占比（至少 50%），网易云仅提取无噪音、高分（>=70）的优质相似歌曲
  const biliTarget = Math.max(Math.floor(limit * 0.55), limit - 10);
  const biliPicked = takeLane(biliLane, biliTarget, 40);
  const similarPicked = takeLane(similarLane, Math.ceil((limit - biliPicked.length) * 0.7), 70);
  const artistPicked = takeLane(artistLane, Math.max(0, limit - biliPicked.length - similarPicked.length), 60);

  // B 站优质完整版 + 网易云高分相似交叉穿插，既有原汁原味的喜好，又有同风格好歌
  const picked = [];
  let bi = 0, si = 0, ai = 0;
  while (picked.length < limit && (bi < biliPicked.length || si < similarPicked.length || ai < artistPicked.length)) {
    if (bi < biliPicked.length && picked.length < limit) picked.push(biliPicked[bi++]);
    if (si < similarPicked.length && picked.length < limit) picked.push(similarPicked[si++]);
    if (ai < artistPicked.length && picked.length < limit) picked.push(artistPicked[ai++]);
  }
  if (picked.length < limit) {
    await loadFallbackLane();
    picked.push.apply(picked, takeLane(fallbackLane, limit - picked.length));
  }
  if (!picked.length) {
    await loadFallbackLane();
    picked.push.apply(picked, takeLane(fallbackLane, limit));
  }
  return filterNcmFullyPlayableSongs(picked.slice(0, limit), ctx);
}

module.exports = {
  tasteNormalizeText,
  tasteTitleKey,
  cleanTasteQuery,
  normalizeTasteKeywordList,
  modSongProviderKey,
  ncmSongIsFullyPlayable,
  filterNcmFullyPlayableSongs,
  extractTasteSeeds,
  fetchTasteAnchoredNcmRecommendations,
};
