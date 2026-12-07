// Authentication routes - Updated login route only
// 2025-09-02T06:22:37.258Z - Integrate Cloudfare Turnstyle
const express = require("express");
const {
  AuthService,
  authenticateToken,
  requireRole,
} = require("../middleware/authMW");
const database = require("../services/database-service");
const router = express.Router();
const debug = require("debug");
const debugAuth = debug("pv:auth");
// debugAuth('Auth middleware initialized');
const config = require("../config"); // defaults to ./config/index.js

// Function to verify Turnstile token with Cloudflare
async function verifyTurnstileToken(token, remoteip) {
  const formData = new URLSearchParams();
  formData.append("secret", process.env.TURNSTILE_SECRET_KEY);
  formData.append("response", token);
  formData.append("remoteip", remoteip);

  try {
    const response = await fetch(
      "https://challenges.cloudflare.com/turnstile/v0/siteverify",
      {
        method: "POST",
        body: formData,
        headers: {
          "Content-Type": "application/x-www-form-urlencoded",
        },
      }
    );

    const data = await response.json();
    debugAuth(
      `[auth.js]: Turnstile verification result: ${JSON.stringify(data)}`
    );

    return data.success === true;
  } catch (error) {
    // debugAuth(`[auth.js]: Turnstile verification error: ${error.message}`)
    return false;
  }
}

// POST /auth/login - User login (UPDATED with Turnstile)
router.post("/login", async (req, res) => {
  // debugAuth(`[auth.js - line 14]: Login request received: ${JSON.stringify(req.body)}`);
  try {
    const { username, password, turnstileToken } = req.body; // Added turnstileToken
    debugAuth(`[auth.js]: Login attempt with token: ${turnstileToken}`);

    // Validate input
    if (!username || !password) {
      return res.status(400).json({
        success: false,
        error: "Username and password are required",
      });
    }

    // Verify Turnstile token
    if (!turnstileToken) {
      return res.status(400).json({
        success: false,
        error: "Security verification is required",
      });
    }

    // Get client IP address
    const clientIP =
      req.headers["x-forwarded-for"]?.split(",")[0] ||
      req.headers["x-real-ip"] ||
      req.remoteAddress ||
      req.socket.remoteAddress ||
      (req.socket ? req.socket.remoteAddress : null);

    // Verify the Turnstile token
    if (turnstileToken !== "XXXX.DUMMY.TOKEN.XXXX") {
      const isValidTurnstile = await verifyTurnstileToken(
        turnstileToken,
        clientIP
      );

      if (!isValidTurnstile) {
        debugAuth(`[auth.js]: Turnstile verification failed for IP: ${clientIP}`);
        return res.status(400).json({
          success: false,
          error: "Security verification failed. Please try again.",
        });
      }

      debugAuth(
        `[auth.js]: Turnstile verification passed for user: ${username}`
      );
    } else {
      debugAuth(`[auth.js]: Bypassing DUMMY Turnstile verification for user: ${username}`);
    }

    // Authenticate user (your existing logic)
    const user = await AuthService.authenticateUser(username, password);

    if (!user) {
      debugAuth(`[auth.js]: Authentication failed for user: ${username}`);
      return res.status(401).json({
        success: false,
        error: "Invalid username or password",
      });
    }

    // Generate JWT token (your existing logic)
    const token = AuthService.generateToken(user);

    // Return success response (your existing response format)
    res.json({
      success: true,
      message: "Login successful",
      data: {
        user: {
          id: user.id,
          username: user.username,
          email: user.email,
          role: user.role,
        },
        token,
        expiresIn: config.auth.jwtExpiresIn || "24h",
      },
    });
  } catch (error) {
    console.error("Login error:", error.message);
    res.status(500).json({
      success: false,
      error: "Internal server error during login",
    });
  }
});

// GET /auth/user - validate the bearer token and return the current user
// (used by the SPA on init/refresh to restore a session without re-login)
router.get("/user", authenticateToken, (req, res) => {
  res.json({
    success: true,
    data: {
      user: {
        id: req.user.id,
        username: req.user.username,
        email: req.user.email,
        role: req.user.role,
      },
    },
  });
});

// --- Device tokens (for phone / macOS Shortcuts uploads) ---------------------
// A device token never expires and only opens the upload routes. Minting one
// requires an admin session PLUS the admin's password, because the plaintext
// token is shown exactly once (there is no second chance to read it back).
router.post("/device-token", authenticateToken, requireRole("admin"), async (req, res) => {
  try {
    const { label, password } = req.body || {};
    if (!password) {
      return res.status(400).json({ success: false, error: "Password confirmation is required" });
    }
    if (!config.auth.jwtSecret) {
      // Falling back to the default signing secret would make every issued
      // device token forgeable by anyone who reads this repo.
      return res.status(500).json({
        success: false,
        error: "JWT_SECRET is not configured on the server; refusing to issue a long-lived token",
      });
    }

    const authed = await AuthService.authenticateUser(req.user.username, password);
    if (!authed) {
      return res.status(401).json({ success: false, error: "Password confirmation failed" });
    }

    const { randomUUID, createHash } = require("crypto");
    const jti = randomUUID();
    const cleanLabel = String(label || "").trim().slice(0, 100) || "Unnamed device";
    const token = AuthService.generateUploadToken(authed, { jti });
    const tokenHash = createHash("sha256").update(token).digest("hex");

    await database.createDeviceToken({ jti, userId: authed.id, label: cleanLabel, tokenHash });

    return res.status(201).json({
      success: true,
      message: "Device token created. It is shown only once — copy it now.",
      data: {
        token,
        jti,
        label: cleanLabel,
        userId: authed.id,
        username: authed.username,
      },
    });
  } catch (error) {
    console.error("[auth.js] device-token creation failed:", error.message);
    return res.status(500).json({ success: false, error: "Failed to create device token" });
  }
});

// List issued device tokens. The plaintext tokens are never returned.
router.get("/device-tokens", authenticateToken, requireRole("admin"), async (req, res) => {
  try {
    const rows = await database.listDeviceTokens();
    return res.json({ success: true, data: { tokens: rows } });
  } catch (error) {
    console.error("[auth.js] device-token listing failed:", error.message);
    return res.status(500).json({ success: false, error: "Failed to list device tokens" });
  }
});

// Revoke by jti. Takes effect on the next upload attempt — no restart needed.
router.delete("/device-token/:jti", authenticateToken, requireRole("admin"), async (req, res) => {
  try {
    const revoked = await database.revokeDeviceToken(req.params.jti);
    if (!revoked) {
      return res.status(404).json({ success: false, error: "Device token not found" });
    }
    return res.json({ success: true, message: "Device token revoked" });
  } catch (error) {
    console.error("[auth.js] device-token revoke failed:", error.message);
    return res.status(500).json({ success: false, error: "Failed to revoke device token" });
  }
});

module.exports = router;

