// Authentication middleware and utilities
const jwt = require('jsonwebtoken')
const database = require('../services/database-service')

// JWT secret key - should be in environment variables
const JWT_SECRET = process.env.JWT_SECRET || 'your-super-secret-jwt-key-change-in-production'
const JWT_EXPIRES_IN = process.env.JWT_EXPIRES_IN || '24h'

class AuthService {
  
  // Generate JWT token
  static generateToken(user) {
    const payload = {
      id: user.id,
      username: user.username,
      email: user.email,
      role: user.role
    }
    
    return jwt.sign(payload, JWT_SECRET, { expiresIn: JWT_EXPIRES_IN })
  }

  // Generate a non-expiring device token for phone/desktop Shortcuts uploads.
  // `jti` links the token to a device_tokens row so it can be revoked.
  // `aud: 'pv-upload'` keeps it out of authenticateToken, so a leaked device
  // token cannot browse private albums or hit admin endpoints.
  static generateUploadToken(user, { jti, expiresIn = null } = {}) {
    const payload = {
      id: user.id,
      username: user.username,
      email: user.email,
      role: user.role,
      aud: UPLOAD_TOKEN_AUDIENCE,
      jti,
    }
    const options = expiresIn ? { expiresIn } : {}
    return jwt.sign(payload, JWT_SECRET, options)
  }

  // Verify JWT token
  static verifyToken(token) {
    try {
      return jwt.verify(token, JWT_SECRET)
    } catch (error) {
      return null
    }
  }

  // Authenticate user based on auth mode
  static async authenticateUser(username, password) {
    const authMode = process.env.AUTH_MODE
  
/*    
    if (authMode === 'demo') {
      return this.authenticateDemoUser(username, password)
    } else {*/
      return this.authenticateDatabaseUser(username, password)
    //}
  }

  /*
  // Demo authentication
  static async authenticateDemoUser(username, password) {
    const user = demoUsers[username]
    const validPassword = demoCredentials[username]
    
    if (user && password === validPassword) {
      return user
    }
    
    return null
  }
*/
  // Database authentication
  static async authenticateDatabaseUser(username, password) {
    try {
      return await database.authenticateUser(username, password)
    } catch (error) {
      console.error('Database authentication error:', error.message)
      return null
    }
  }

  // Get user by ID
  static async getUserById(userId) {
    const authMode = process.env.AUTH_MODE
    
   /* if (authMode === 'demo') {
      // Find demo user by ID
      const user = Object.values(demoUsers).find(u => u.id === parseInt(userId))
      return user || null
    } else {*/
      try {
        return await database.getUserById(userId)
      } catch (error) {
        console.error('Database getUserById error:', error.message)
        return null
      }
    //}
  }
}

// --- Device / upload tokens -------------------------------------------------
// A device token is the same JWT user payload, but:
//   - it never expires (no `exp` claim), so a phone Shortcut does not rot daily
//   - it carries aud: 'pv-upload', so `authenticateToken` REJECTS it. It is only
//     accepted by `authenticateUpload`, which is applied to the upload routes.
// The token's signature stays valid if the JWT secret rotates, so every device
// token also carries a `jti` that is checked against the device_tokens table on
// each use. Revoking a row kills that token immediately.
const UPLOAD_TOKEN_AUDIENCE = 'pv-upload';

class UploadTokenError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

// Verify an upload token. Used both by the middleware and by the "show this
// token once" admin endpoint, so the checks live in one place.
const verifyUploadToken = async (token) => {
  const decoded = jwt.verify(token, JWT_SECRET);
  if (decoded.aud !== UPLOAD_TOKEN_AUDIENCE) {
    throw new UploadTokenError(403, 'Not an upload token')
  }
  if (!decoded.jti || !decoded.id) {
    throw new UploadTokenError(403, 'Malformed upload token')
  }
  const record = await database.getDeviceToken(decoded.jti);
  if (!record) {
    throw new UploadTokenError(403, 'Upload token revoked')
  }
  if (Number(record.user_id) !== Number(decoded.id)) {
    throw new UploadTokenError(403, 'Upload token does not match its user')
  }
  const user = await AuthService.getUserById(decoded.id);
  if (!user) {
    throw new UploadTokenError(403, 'User not found')
  }
  return { user, jti: decoded.jti };
}

// JWT Authentication Middleware
const authenticateToken = async (req, res, next) => {
  const authHeader = req.headers['authorization']
  const token = authHeader && authHeader.split(' ')[1] // Bearer TOKEN

  if (!token) {
    return res.status(401).json({
      success: false,
      error: 'Access token required'
    })
  }

  try {
    const decoded = AuthService.verifyToken(token)
    if (!decoded) {
      return res.status(403).json({
        success: false,
        error: 'Invalid or expired token'
      })
    }

    // Device tokens are upload-only. Rejecting them here (rather than trusting
    // the jti lookup alone) is what keeps a token pasted into a Shortcut from
    // also reading private albums or minting further tokens.
    if (decoded.aud === UPLOAD_TOKEN_AUDIENCE) {
      return res.status(403).json({
        success: false,
        error: 'This token can only be used to upload'
      })
    }

    // Get full user data
    const user = await AuthService.getUserById(decoded.id)
    if (!user) {
      return res.status(403).json({
        success: false,
        error: 'User not found'
      })
    }

    req.user = user
    next()
  } catch (error) {
    console.error('Auth middleware error:', error.message)
    return res.status(403).json({
      success: false,
      error: 'Token verification failed'
    })
  }
}

// Like authenticateToken, but never rejects — sets req.user when a valid
// token is present, otherwise leaves it unset and continues. Lets a single
// route serve anonymous and authenticated callers differently (e.g. hiding
// private albums from anonymous requests).
const authenticateOptional = async (req, res, next) => {
  const authHeader = req.headers['authorization']
  const token = authHeader && authHeader.split(' ')[1]

  if (!token) return next()

  try {
    const decoded = AuthService.verifyToken(token)
    // Device tokens are not sessions: an upload-only token must not be able to
    // see private albums through the optional-auth path either.
    if (decoded && decoded.aud !== UPLOAD_TOKEN_AUDIENCE) {
      const user = await AuthService.getUserById(decoded.id)
      if (user) req.user = user
    }
  } catch (error) {
    console.error('Optional auth middleware error:', error.message)
  }
  next()
}

// Role-based authorization middleware

// Accepts EITHER a device token (aud: 'pv-upload', checked against
// device_tokens so it can be revoked) OR a normal session JWT, so the browser's
// own upload path keeps working unchanged. Anything presenting a token here is
// placed in req.user; no token at all falls through to the route's own handling.
const authenticateUpload = async (req, res, next) => {
  const authHeader = req.headers['authorization']
  const token = authHeader && authHeader.split(' ')[1]

  if (!token) return next()

  try {
    const decoded = jwt.verify(token, JWT_SECRET)
    if (decoded.aud === UPLOAD_TOKEN_AUDIENCE) {
      const { user, jti } = await verifyUploadToken(token)
      req.user = user
      req.deviceTokenId = jti
      return next()
    }
  } catch (error) {
    if (error.status) {
      return res.status(error.status).json({ success: false, error: error.message })
    }
    // A missing device_tokens table must not break ordinary (non-device) tokens.
    if (error.name === 'JsonWebTokenError' || error.name === 'TokenExpiredError') {
      // Signature/expiry problem: fall through to the normal check below, which
      // returns the same 403 payloads the routes returned before this existed.
    } else if (error.code === 'ER_NO_SUCH_TABLE') {
      console.error('authenticateUpload: device_tokens table missing:', error.message)
      return res.status(403).json({ success: false, error: 'Upload token revoked' })
    } else {
      console.error('authenticateUpload error:', error.message)
      return res.status(403).json({ success: false, error: 'Token verification failed' })
    }
  }

  return authenticateToken(req, res, next)
}

const requireRole = (roles) => {
  return (req, res, next) => {
    if (!req.user) {
      return res.status(401).json({
        success: false,
        error: 'Authentication required'
      })
    }

    const userRoles = Array.isArray(roles) ? roles : [roles]
    if (!userRoles.includes(req.user.role)) {
      return res.status(403).json({
        success: false,
        error: 'Insufficient permissions'
      })
    }

    next()
  }
}

module.exports = {
  AuthService,
  authenticateToken,
  authenticateOptional,
  authenticateUpload,
  verifyUploadToken,
  requireRole,
  UploadTokenError,
  UPLOAD_TOKEN_AUDIENCE,
}

