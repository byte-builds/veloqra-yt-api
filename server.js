const express = require('express');
const cors = require('cors');
const { spawn } = require('child_process');

const app = express();
const PORT = process.env.PORT || 3000;

// السماح لموقعك على Vercel بالوصول للسيرفر
const allowedOrigins = (process.env.ALLOWED_ORIGINS || '').split(',').map(s => s.trim()).filter(Boolean);
app.use(cors({
  origin: (origin, cb) => {
    if (!origin || !allowedOrigins.length || allowedOrigins.includes(origin)) return cb(null, true);
    cb(new Error('Not allowed by CORS'));
  }
}));
app.use(express.json());

// مسار فحص الحالة (عشان UptimeRobot يخليه صاحي)
app.get('/health', (req, res) => {
  res.json({ ok: true, status: 'alive', time: new Date().toISOString() });
});

app.get('/', (req, res) => {
  res.send('Veloqra YouTube API is running');
});

function isValidYouTubeUrl(url) {
  try {
    const u = new URL(url);
    const host = u.hostname.replace(/^www\./, '').replace(/^m\./, '');
    return ['youtube.com', 'youtu.be', 'music.youtube.com'].includes(host);
  } catch {
    return false;
  }
}

// جلب البيانات + الصور المصغرة + الإحصائيات + تقدير الأرباح
app.post('/api/youtube/info', (req, res) => {
  const { url } = req.body || {};
  if (!url || !isValidYouTubeUrl(url)) {
    return res.status(400).json({ error: 'Invalid YouTube URL' });
  }

  const proc = spawn('yt-dlp', [
    '--dump-single-json',
    '--no-warnings',
    '--no-playlist',
    '--skip-download',
    '--socket-timeout', '12',
    '--retries', '1',
    '--extractor-args', 'youtube:player_client=android,ios,web',
    url
  ]);

  let stdout = '';
  let stderr = '';
  proc.stdout.on('data', chunk => { stdout += chunk.toString(); });
  proc.stderr.on('data', chunk => { stderr += chunk.toString(); });

  proc.on('error', (err) => {
    console.error('yt-dlp spawn error:', err);
    res.status(500).json({ error: 'yt-dlp not available on server', details: err.message });
  });

  proc.on('close', code => {
    if (code !== 0) {
      const cleanErr = stderr.trim().split('\n').slice(-2).join(' | ');
      console.error('yt-dlp failed:', cleanErr);
      return res.status(400).json({
        error: 'Failed to fetch video info',
        details: cleanErr || `Exit code ${code}`
      });
    }
    try {
      const data = JSON.parse(stdout);
      const id = data.id;
      const views = Number(data.view_count || 0);
      const likes = Number(data.like_count || 0);
      const comments = Number(data.comment_count || 0);
      const duration = Number(data.duration || 0);
      const isShort = /\/shorts\//i.test(url) || (duration > 0 && duration <= 60 && data.height > data.width);

      const rpmMin = isShort ? 0.03 : 0.8;
      const rpmMax = isShort ? 0.12 : 4.0;
      const estimatedEarnings = {
        min: Number(((views / 1000) * rpmMin).toFixed(2)),
        max: Number(((views / 1000) * rpmMax).toFixed(2)),
        currency: 'USD',
        note: 'Illustrative estimate only (actual YouTube RPM varies by country & niche)'
      };

      const availableHeights = [...new Set(
        (data.formats || [])
          .filter(f => f.vcodec && f.vcodec !== 'none' && f.height)
          .map(f => f.height)
      )].sort((a, b) => b - a);

      const standardQualities = [2160, 1440, 1080, 720, 480, 360].filter(h =>
        availableHeights.some(ah => ah >= h - 40 && ah <= h + 40)
      );

      const thumbnails = [
        { label: 'Max Res (1280×720)', url: `https://i.ytimg.com/vi/${id}/maxresdefault.jpg` },
        { label: 'SD (640×480)', url: `https://i.ytimg.com/vi/${id}/sddefault.jpg` },
        { label: 'HQ (480×360)', url: `https://i.ytimg.com/vi/${id}/hqdefault.jpg` },
        { label: 'MQ (320×180)', url: `https://i.ytimg.com/vi/${id}/mqdefault.jpg` }
      ];

      res.json({
        id,
        title: data.title || 'YouTube Video',
        description: data.description || '',
        channel: data.uploader || data.channel || 'YouTube',
        channelUrl: data.channel_url || '',
        subscribers: data.channel_follower_count || null,
        uploadDate: data.upload_date || null,
        duration,
        isShort,
        stats: {
          views,
          likes,
          comments,
          engagementRate: views > 0 ? Number((((likes + comments) / views) * 100).toFixed(2)) : 0
        },
        estimatedEarnings,
        thumbnail: data.thumbnail || thumbnails[0].url,
        thumbnails,
        qualities: standardQualities.length ? standardQualities : [720, 480, 360],
        tags: (data.tags || []).slice(0, 20)
      });
    } catch {
      res.status(500).json({ error: 'Failed to parse video metadata' });
    }
  });
});

// تحميل الفيديو أو الصوت مباشرة
app.get('/api/youtube/download', (req, res) => {
  const { url, type = 'video', quality = '720' } = req.query;
  if (!url || !isValidYouTubeUrl(url)) {
    return res.status(400).send('Invalid YouTube URL');
  }

  const isAudio = type === 'audio';
  const ext = isAudio ? 'mp3' : 'mp4';
  const filename = `veloqra-yt-${Date.now()}.${ext}`;

  res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
  res.setHeader('Content-Type', isAudio ? 'audio/mpeg' : 'video/mp4');

  const args = isAudio
    ? ['-f', 'bestaudio/best', '-x', '--audio-format', 'mp3', '--no-playlist', '-o', '-', url]
    : [
        '-f', `bestvideo[height<=${Number(quality) || 720}][ext=mp4]+bestaudio[ext=m4a]/best[height<=${Number(quality) || 720}][ext=mp4]/best`,
        '--merge-output-format', 'mp4',
        '--no-playlist',
        '-o', '-',
        url
      ];

  const proc = spawn('yt-dlp', args);
  proc.stdout.pipe(res);

  req.on('close', () => {
    if (!proc.killed) proc.kill('SIGKILL');
  });

  proc.on('error', () => {
    if (!res.headersSent) res.status(500).send('yt-dlp not found');
  });
});

app.listen(PORT, () => {
  console.log(`Veloqra YouTube API running on port ${PORT}`);
});
