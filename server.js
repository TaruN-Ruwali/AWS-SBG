const express = require('express');
const path = require('path');
const os = require('os');
const app = express();

// Disable x-powered-by header to prevent fingerprinting (SEC-05)
app.disable('x-powered-by');

// Security Headers Middleware (SEC-03, SEC-05)
app.use((req, res, next) => {
  res.setHeader(
    'Content-Security-Policy',
    "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline' https://fonts.googleapis.com; font-src 'self' https://fonts.gstatic.com; img-src 'self' data: https:; connect-src 'self'; frame-ancestors 'none'; object-src 'none'; base-uri 'self'; form-action 'self';"
  );
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Strict-Transport-Security', 'max-age=31536000; includeSubDomains');
  res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
  res.setHeader('Permissions-Policy', 'camera=(), microphone=(), geolocation=()');
  res.setHeader('Cross-Origin-Opener-Policy', 'same-origin');
  next();
});

// Enforce body size limits to prevent DoS (SEC-06)
app.use(express.json({ limit: '10kb' }));
app.use(express.urlencoded({ extended: true, limit: '10kb' }));

// Serve static assets from public/
app.use(express.static(path.join(__dirname, 'public'), {
  dotfiles: 'ignore',
  index: 'index.html',
  maxAge: '1d'
}));

// Rate limiter for contact API (SEC-02: max 5 requests per 15 minutes per IP)
const contactRateLimits = new Map();
const RATE_LIMIT_WINDOW_MS = 15 * 60 * 1000;
const MAX_REQUESTS_PER_WINDOW = 5;

// Periodically purge stale IP entries
setInterval(() => {
  const now = Date.now();
  for (const [ip, timestamps] of contactRateLimits.entries()) {
    const valid = timestamps.filter(t => now - t < RATE_LIMIT_WINDOW_MS);
    if (valid.length === 0) {
      contactRateLimits.delete(ip);
    } else {
      contactRateLimits.set(ip, valid);
    }
  }
}, 5 * 60 * 1000).unref();

function rateLimitContact(req, res, next) {
  const clientIp = req.ip || req.connection.remoteAddress || 'unknown';
  const now = Date.now();
  const timestamps = contactRateLimits.get(clientIp) || [];
  const recent = timestamps.filter(t => now - t < RATE_LIMIT_WINDOW_MS);

  if (recent.length >= MAX_REQUESTS_PER_WINDOW) {
    const oldest = recent[0];
    const retryAfterSeconds = Math.ceil((oldest + RATE_LIMIT_WINDOW_MS - now) / 1000);
    res.setHeader('Retry-After', retryAfterSeconds);
    return res.status(429).json({
      ok: false,
      error: `Too many submissions. Please wait ${retryAfterSeconds} seconds before trying again.`
    });
  }

  recent.push(now);
  contactRateLimits.set(clientIp, recent);
  next();
}

// Mask email for PII safety in logs (SEC-07)
function maskEmail(email) {
  const parts = email.split('@');
  if (parts.length !== 2) return '***';
  const name = parts[0];
  const domain = parts[1];
  const maskedName = name.length > 2 ? `${name[0]}***${name[name.length - 1]}` : `${name[0]}***`;
  return `${maskedName}@${domain}`;
}

// Contact form endpoint with strict input validation, rate limiting, and safe logging (SEC-02, SEC-06, SEC-07)
app.post('/api/contact', rateLimitContact, (req, res) => {
  const { name, email, subject, message } = req.body;

  // Type & existence checks
  if (typeof name !== 'string' || typeof email !== 'string' || typeof message !== 'string') {
    return res.status(400).json({ ok: false, error: 'Invalid payload format: name, email, and message must be strings.' });
  }

  const trimmedName = name.trim();
  const trimmedEmail = email.trim().toLowerCase();
  const trimmedSubject = typeof subject === 'string' ? subject.trim() : '';
  const trimmedMessage = message.trim();

  // Length constraints
  if (trimmedName.length < 1 || trimmedName.length > 100) {
    return res.status(400).json({ ok: false, error: 'Name must be between 1 and 100 characters.' });
  }

  const emailRegex = /^[a-zA-Z0-9.!#$%&'*+/=?^_`{|}~-]+@[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?(?:\.[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?)+$/;
  if (trimmedEmail.length < 3 || trimmedEmail.length > 254 || !emailRegex.test(trimmedEmail)) {
    return res.status(400).json({ ok: false, error: 'Please enter a valid email address.' });
  }

  if (trimmedSubject.length > 200) {
    return res.status(400).json({ ok: false, error: 'Subject cannot exceed 200 characters.' });
  }

  if (trimmedMessage.length < 1 || trimmedMessage.length > 5000) {
    return res.status(400).json({ ok: false, error: 'Message must be between 1 and 5000 characters.' });
  }

  // Safe logging with CRLF stripping and email masking (SEC-07)
  const safeLog = {
    name: trimmedName.replace(/[\r\n]/g, '').slice(0, 50),
    email: maskEmail(trimmedEmail.replace(/[\r\n]/g, '')),
    subjectLength: trimmedSubject.length,
    messageLength: trimmedMessage.length,
    receivedAt: new Date().toISOString()
  };
  console.log('[Audit] New verified contact submission:', safeLog);

  return res.json({ ok: true, message: 'Message received! We typically respond within 1-2 business days.' });
});

// Centralized error handler to prevent stack disclosure
app.use((err, req, res, next) => {
  console.error('[Error]', err.message || err);
  if (res.headersSent) return next(err);
  res.status(err.status || 500).json({ ok: false, error: 'An unexpected server error occurred.' });
});

// Helper to get local Wi-Fi / LAN IP address
function getLocalIp() {
  const interfaces = os.networkInterfaces();
  for (const name of Object.keys(interfaces)) {
    for (const iface of interfaces[name]) {
      if (iface.family === 'IPv4' && !iface.internal) {
        return iface.address;
      }
    }
  }
  return 'localhost';
}

const PORT = process.env.PORT || 3000;
// Default to 127.0.0.1 for local development security (SEC-09)
const HOST = process.env.HOST || (process.env.NODE_ENV === 'production' ? '0.0.0.0' : '127.0.0.1');

app.listen(PORT, HOST, () => {
  const localIp = getLocalIp();
  console.log(`====================================================`);
  console.log(`🚀 AWS SBG Server Running (Hardened & Protected)`);
  console.log(`💻 Local Machine:       http://${HOST}:${PORT}`);
  if (HOST === '0.0.0.0') {
    console.log(`📱 Other Devices/Wi-Fi: http://${localIp}:${PORT}`);
  }
  console.log(`====================================================`);
});
