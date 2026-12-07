const debug = require("debug");
// Debug namespaces
const debugDBService = debug("pv:database-service");
// Database configuration and connection setup
const mysql = require("mysql2/promise");
const bcrypt = require("bcryptjs");
const config = require('../config'); // defaults to ./config/index.js


// --- Slug helpers -----------------------------------------------------------
function slugify(input) {
  return String(input || '')
    .normalize('NFKD')                  // split accents
    .replace(/[\u0300-\u036f]/g, '')    // strip diacritics
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')        // non-alnum -> hyphen
    .replace(/^-+|-+$/g, '')            // trim hyphens
    .slice(0, 80);
}

function makeSlugWithId(name, id) {
  // Convert to lowercase and replace dots with dashes
  const base = name.toLowerCase().replace(/\./g, '-');
  return base || String(id);
}

class Database {
  constructor() {
    this.pool = null;
    this.isInitialized = false;
  }

  // Initialize database connection pool
  async initialize() {
    if (this.isInitialized) return;

    try {
      this.pool = mysql.createPool(config.database);
      const connection = await this.pool.getConnection();
      await connection.ping();
      connection.release();

      this.isInitialized = true;

      // Check if users exist before initializing defaults
      const users = await this.getAllUsers();
      if (users.length === 0) {
        await this.initializeDefaultUsers();
      } 
      // else {
      //   debugDBService(`${users.length} users already exist.`);
      // }

      return connection;
    } catch (error) {
      debugDBService("Failed to initialize database:", error.message);
      throw error;
    }
  }

  // Check if database is up and running
  async isHealthy() {
    if (!this.isInitialized || !this.pool) {
      // Pool never came up (initialize() threw at startup). Without this the
      // health check reports a bare failure with no reason at all.
      debugDBService("Database not initialized — pool was never created");
      return false;
    }

    try {
      const connection = await this.pool.getConnection();
      await connection.ping();
      connection.release();
      return true;
    } catch (error) {
      debugDBService("Database health check failed:", error.message);
      return false;
    }
  }

  // Initialize default users with proper password hashing
  async initializeDefaultUsers() {
    try {
      const users = [
        {
          username: "admin",
          email: "admin@pv.local",
          password: "admin123",
          role: "admin",
        },
        {
          username: "user",
          email: "user@pv.local",
          password: "user123",
          role: "user",
        },
      ];

      for (const userData of users) {
        await this.createUserIfNotExists(userData);
      }
    } catch (error) {
      console.error(
        "Warning: Could not initialize default users:",
        error.message
      );
    }
  }

  // Create user if not exists
  async createUserIfNotExists({ username, email, password, role }) {
    const connection = await this.pool.getConnection();
    try {
      // Check if user exists
      const [existing] = await connection.execute(
        "SELECT id FROM users WHERE username = ? OR email = ?",
        [username, email]
      );

      if (existing.length > 0) {
        throw new Error("User already exists");
      }

      // Hash password
      const passwordHash = await bcrypt.hash(password, 10);

      // Create user
      const [result] = await connection.execute(
        "INSERT INTO users (username, email, password_hash, role) VALUES (?, ?, ?, ?)",
        [username, email, passwordHash, role]
      );

      // Return user data with the new ID
      return {
        id: result.insertId,
        username,
        email,
        role,
      };
    } finally {
      connection.release();
    }
  }

  // Get database connection
  getConnection() {
    if (!this.isInitialized) {
      throw new Error("Database not initialized. Call initialize() first.");
    }
    return this.pool;
  }

  // User authentication methods
  async authenticateUser(username, password) {
    const connection = await this.pool.getConnection();
    try {
      const [rows] = await connection.execute(
        "SELECT id, username, email, password_hash, role, is_active FROM users WHERE username = ? AND is_active = TRUE",
        [username]
      );
      if (rows.length === 0) {
        return null; // User not found
      }

      const user = rows[0];
      const isValid = await bcrypt.compare(password, user.password_hash);

      if (!isValid) {
        return null; // Invalid password
      }

      // Update last login
      await connection.execute(
        "UPDATE users SET last_login = CURRENT_TIMESTAMP WHERE id = ?",
        [user.id]
      );

      // Return user without password hash
      return {
        id: user.id,
        username: user.username,
        email: user.email,
        role: user.role,
        isActive: user.is_active,
      };
    } finally {
      connection.release();
    }
  }

  // Get user by ID
  async getUserById(userId) {
    const connection = await this.pool.getConnection();
    try {
      const [rows] = await connection.execute(
        "SELECT id, username, email, role, is_active, created_at, last_login FROM users WHERE id = ? AND is_active = TRUE",
        [userId]
      );

      return rows.length > 0 ? rows[0] : null;
    } finally {
      connection.release();
    }
  }

  // Get all users
  async getAllUsers() {
    const connection = await this.pool.getConnection();
    if (!this.isInitialized) {
      throw new Error("Database not initialized. Call initialize() first.");
    }
    try {
      const [rows] = await connection.execute(
        "SELECT id, username, email, role, is_active, created_at, last_login FROM users"
      );
      return rows;
    } finally {
      connection.release();
    }
  }

  // Create new user
  async createUser({ username, email, password, role = "user" }) {
    const connection = await this.pool.getConnection();
    try {
      // Check if user already exists
      const [existing] = await connection.execute(
        "SELECT id FROM users WHERE username = ? OR email = ?",
        [username, email]
      );

      if (existing.length > 0) {
        throw new Error("User with this username or email already exists");
      }

      // Hash password
      const passwordHash = await bcrypt.hash(password, 10);

      // Create user
      const [result] = await connection.execute(
        "INSERT INTO users (username, email, password_hash, role) VALUES (?, ?, ?, ?)",
        [username, email, passwordHash, role]
      );

      return result.insertId;
    } finally {
      connection.release();
    }
  }

  // ========================= DEVICE TOKEN METHODS =========================
  // Non-expiring API tokens used by iOS/macOS Shortcuts to upload photos.
  // The JWTs are self-contained, but a row per token keeps them revocable and
  // lets the UI list which devices hold one. Only the SHA-256 of the token is
  // stored, so a database dump cannot be replayed against the API.

  async ensureDeviceTokensTable() {
    if (this.deviceTokensReady) return;
    await this.pool.execute(
      `CREATE TABLE IF NOT EXISTS device_tokens (
        id INT AUTO_INCREMENT PRIMARY KEY,
        jti CHAR(36) NOT NULL UNIQUE,
        user_id INT NOT NULL,
        label VARCHAR(100) NOT NULL,
        token_hash CHAR(64) NOT NULL,
        created_at DATETIME NOT NULL,
        last_used_at DATETIME NULL,
        INDEX idx_device_tokens_user (user_id)
      )`
    );
    this.deviceTokensReady = true;
  }

  async createDeviceToken({ jti, userId, label, tokenHash }) {
    await this.ensureDeviceTokensTable();
    const connection = await this.pool.getConnection();
    try {
      await connection.execute(
        "INSERT INTO device_tokens (jti, user_id, label, token_hash, created_at) VALUES (?, ?, ?, ?, ?)",
        [jti, userId, label, tokenHash, new Date()]
      );
      return true;
    } finally {
      connection.release();
    }
  }

  // Returns { user_id, label, last_used_at } when the jti is live, else null.
  async getDeviceToken(jti) {
    await this.ensureDeviceTokensTable();
    const connection = await this.pool.getConnection();
    try {
      const [rows] = await connection.execute(
        "SELECT user_id, label, last_used_at FROM device_tokens WHERE jti = ?",
        [jti]
      );
      return rows.length ? rows[0] : null;
    } finally {
      connection.release();
    }
  }

  async touchDeviceToken(jti) {
    try {
      await this.pool.execute(
        "UPDATE device_tokens SET last_used_at = ? WHERE jti = ?",
        [new Date(), jti]
      );
    } catch (err) {
      // Best-effort telemetry; never fail an upload over it.
      debugDBService("touchDeviceToken failed:", err.message);
    }
  }

  async listDeviceTokens(userId = null) {
    await this.ensureDeviceTokensTable();
    const connection = await this.pool.getConnection();
    try {
      const [rows] = userId
        ? await connection.execute(
          "SELECT jti, user_id, label, created_at, last_used_at FROM device_tokens WHERE user_id = ? ORDER BY created_at DESC",
          [userId]
        )
        : await connection.execute(
          "SELECT jti, user_id, label, created_at, last_used_at FROM device_tokens ORDER BY created_at DESC"
        );
      return rows;
    } finally {
      connection.release();
    }
  }

  // Returns the number of rows deleted (0 = unknown or already revoked).
  async revokeDeviceToken(jti) {
    await this.ensureDeviceTokensTable();
    const connection = await this.pool.getConnection();
    try {
      const [result] = await connection.execute(
        "DELETE FROM device_tokens WHERE jti = ?",
        [jti]
      );
      return result.affectedRows;
    } finally {
      connection.release();
    }
  }

  // ========================= ALBUM METHODS =========================

  // Create new album
  async createAlbum({ name, path, description = null, month = null, year = null, isPrivate = true }) {
    const connection = await this.pool.getConnection();
    try {
      // Check if album with this path already exists
      const [existing] = await connection.execute(
        "SELECT id FROM albums WHERE path = ?",
        [path]
      );

      if (existing.length > 0) {
        // debugDBService("Album with this path already exists");
        return { result: false, message: "Album with this path already exists" };
      }

      // Generate initial slug from name (will be updated with ID-based slug after insert)
      const initialSlug = name.toLowerCase().replace(/\./g, '-') || '';
      const now = new Date();

      // Insert album with slug, created_at, and updated_at to satisfy NOT NULL constraints
      const [result] = await connection.execute(
        "INSERT INTO albums (name, slug, path, description, month, year, counter, is_private, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
        [name, initialSlug, path, description, month, year, 0, isPrivate ? 1 : 0, now, now]
      );

      const albumId = result.insertId;

      // Generate final slug using the ID and update the record
      const finalSlug = makeSlugWithId(name, albumId);
      
      // Only update if the slug changed (i.e., if name was empty and we used ID)
      if (finalSlug !== initialSlug) {
        await connection.execute(
          "UPDATE albums SET slug = ? WHERE id = ?",
          [finalSlug, albumId]
        );
      }

      // Return the complete album data
      return { result: true, message: "Album created successfully" };
    } finally {
      connection.release();
    }
  }

  // Get album by name
  async getAlbumByName(name) {
    const connection = await this.pool.getConnection();
    try {
      const [rows] = await connection.execute(
        "SELECT id, name, slug, path, description, is_private, created_at, updated_at FROM albums WHERE TRIM(name) = TRIM(?)",
        [name]
      );

      return rows.length > 0 ? rows[0] : null;
    } finally {
      connection.release();
    }
  }

  // Get album by ID
  async getAlbumById(albumId) {
    const connection = await this.pool.getConnection();
    try {
      const [rows] = await connection.execute(
        "SELECT id, name, slug, path, description, created_at, updated_at FROM albums WHERE id = ?",
        [albumId]
      );

      return rows.length > 0 ? rows[0] : null;
    } finally {
      connection.release();
    }
  }

  // Get album by path
  async getAlbumByPath(path) {
    const connection = await this.pool.getConnection();
    try {
      const [rows] = await connection.execute(
        "SELECT id, name, slug, path, description, created_at, updated_at FROM albums WHERE path = ?",
        [path]
      );

      return rows.length > 0 ? rows[0] : null;
    } finally {
      connection.release();
    }
  }

  // Get all albums
  async getAllAlbums() {
    const connection = await this.pool.getConnection();
    try {
      const [rows] = await connection.execute(
        "SELECT name, slug, path, description, counter, cover, year, month, is_private, created_at, updated_at FROM albums ORDER BY created_at DESC"
      );
      return rows;
    } finally {
      connection.release();
    }
  }

  // Update album
  async updateAlbumDescription(albumId, { name, path, description, month, year, cover, isPrivate }) {
    const connection = await this.pool.getConnection();
    try {
      // If name is being updated, we might want to update the slug too
      let updateQuery = "UPDATE albums SET updated_at = CURRENT_TIMESTAMP";
      let params = [];

      if (name !== undefined) {
        updateQuery += ", name = ?, slug = ?";
        const newSlug = makeSlugWithId(name, albumId);
        params.push(name, newSlug);
      }

      if (path !== undefined) {
        updateQuery += ", path = ?";
        params.push(path);
      }

      if (description !== undefined) {
        updateQuery += ", description = ?";
        params.push(description);
      }

      if (month !== undefined) {
        updateQuery += ", month = ?";
        params.push(month);
      }

      if (year !== undefined) {
        updateQuery += ", year = ?";
        params.push(year);
      }

      if (cover !== undefined) {
        updateQuery += ", cover = ?";
        params.push(cover);
      }

      if (isPrivate !== undefined) {
        updateQuery += ", is_private = ?";
        params.push(isPrivate ? 1 : 0);
      }

      updateQuery += " WHERE id = ?";
      params.push(albumId);

      const [result] = await connection.execute(updateQuery, params);

      return result.affectedRows > 0;
    } finally {
      connection.release();
    }
  }

  // Set the album cover, but only if one hasn't been chosen yet. The WHERE
  // clause does the "only if empty" check so concurrent uploads can't race.
  async setAlbumCoverIfEmpty(coverFilename, albumName) {
    const connection = await this.pool.getConnection();
    try {
      const [result] = await connection.execute(
        "UPDATE albums SET cover = ? WHERE name = ? AND cover IS NULL",
        [coverFilename, albumName]
      );
      return result.affectedRows > 0;
    } finally {
      connection.release();
    }
  }

  // Set, never add: the caller recounts MinIO, so this is idempotent and a
  // repeated or retried write converges on the same number instead of drifting.
  async setFileCounter(count, albumName) {
    let updateQuery = " UPDATE albums SET counter = ? WHERE name = ?";
    const params = [count, albumName];


    const connection = await this.pool.getConnection();
    try {
      const [result] = await connection.execute(updateQuery, params);
      return result.affectedRows > 0;
    } finally {
      connection.release();
    }
  }


  // Delete album
  async deleteAlbum(albumId) {
    const connection = await this.pool.getConnection();
    try {
      const [result] = await connection.execute(
        "DELETE FROM albums WHERE id = ?",
        [albumId]
      );

      return result.affectedRows > 0;
    } finally {
      connection.release();
    }
  }

  // Close database connection
  async close() {
    if (this.pool) {
      await this.pool.end();
      this.isInitialized = false;
    }
  }
}

// Create singleton instance
const database = new Database();

module.exports = database;