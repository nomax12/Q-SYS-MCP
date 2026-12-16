import fs from "node:fs";
import http from "node:http";
import https from "node:https";

export interface CoreManagerApiOptions {
  host: string;
  port?: number;
  scheme?: "https" | "http";
  username?: string;
  password?: string;
  /** Q-SYS Cores ship with self-signed device certificates; default false unless caCertPath is set. */
  rejectUnauthorized?: boolean;
  /** Optional path to a PEM CA certificate bundle to trust for Core Manager HTTPS. */
  caCertPath?: string;
  /** Must be explicitly set true to allow sending a password over cleartext HTTP. */
  allowInsecureHttpAuth?: boolean;
  timeoutMs?: number;
  /** Maximum response body size in bytes (default 10 MB). */
  maxResponseBytes?: number;
}

export interface CoreManagerResponse<T = unknown> {
  statusCode: number;
  data: T;
}

const DEFAULT_MAX_RESPONSE_BYTES = 10 * 1024 * 1024; // 10 MB

/**
 * HTTP/HTTPS client for the Q-SYS Core Manager Management API (/api/v0/...).
 * Handles keep-alive pooling, self-signed or CA-verified TLS, required Host header,
 * access_mode detection, Bearer token lifecycle, and stream error/size safety.
 */
export class CoreManagerApiClient {
  readonly host: string;
  readonly port: number;
  readonly scheme: "https" | "http";
  private readonly username?: string;
  private readonly password?: string;
  private readonly timeoutMs: number;
  private readonly maxResponseBytes: number;
  private readonly agent: http.Agent | https.Agent;
  private bearerToken: string | null = null;
  private cachedAccessMode: "open" | "protected" | "unknown" | null = null;

  constructor(options: CoreManagerApiOptions) {
    this.host = options.host;
    this.scheme = options.scheme ?? "https";
    this.port = options.port ?? (this.scheme === "https" ? 443 : 80);
    this.username = options.username;
    this.password = options.password;
    this.timeoutMs = options.timeoutMs ?? 10_000;
    this.maxResponseBytes = options.maxResponseBytes ?? DEFAULT_MAX_RESPONSE_BYTES;

    if (this.scheme === "http" && this.password && !options.allowInsecureHttpAuth) {
      throw new Error(
        "Refusing to send Core Manager credentials over cleartext HTTP. Use scheme='https' (or set allowInsecureHttpAuth=true for local testing)."
      );
    }

    if (this.scheme === "https") {
      const ca = options.caCertPath ? fs.readFileSync(options.caCertPath, "utf8") : undefined;
      const rejectUnauthorized = options.rejectUnauthorized ?? Boolean(ca);
      this.agent = new https.Agent({
        keepAlive: true,
        rejectUnauthorized,
        ...(ca ? { ca } : {}),
      });
    } else {
      this.agent = new http.Agent({ keepAlive: true });
    }
  }

  destroy(): void {
    this.agent.destroy();
  }

  private rawRequest<T = unknown>(
    method: string,
    apiPath: string,
    body?: unknown,
    extraHeaders: Record<string, string> = {}
  ): Promise<CoreManagerResponse<T>> {
    return new Promise((resolve, reject) => {
      let settled = false;
      const done = (fn: () => void) => {
        if (settled) return;
        settled = true;
        fn();
      };

      const payload = body !== undefined ? JSON.stringify(body) : undefined;
      const hostHeader =
        (this.scheme === "https" && this.port === 443) ||
        (this.scheme === "http" && this.port === 80)
          ? this.host
          : `${this.host}:${this.port}`;

      const headers: Record<string, string> = {
        Host: hostHeader,
        Accept: "application/json",
        ...extraHeaders,
      };

      if (payload !== undefined) {
        headers["Content-Type"] = "application/json";
        headers["Content-Length"] = String(Buffer.byteLength(payload, "utf8"));
      }

      if (this.bearerToken && !headers.Authorization) {
        headers.Authorization = `Bearer ${this.bearerToken}`;
      }

      const transport = this.scheme === "https" ? https : http;
      const req = transport.request(
        {
          hostname: this.host,
          port: this.port,
          path: apiPath,
          method,
          headers,
          agent: this.agent,
          timeout: this.timeoutMs,
        },
        (res) => {
          const chunks: Buffer[] = [];
          let totalBytes = 0;

          res.on("error", (err) => {
            done(() =>
              reject(
                new Error(
                  `Core Manager API response stream error (${method} ${apiPath}): ${err.message}`
                )
              )
            );
          });

          res.on("aborted", () => {
            done(() =>
              reject(
                new Error(`Core Manager API response aborted mid-stream (${method} ${apiPath})`)
              )
            );
          });

          res.on("data", (chunk: Buffer) => {
            totalBytes += chunk.length;
            if (totalBytes > this.maxResponseBytes) {
              req.destroy();
              res.destroy();
              done(() =>
                reject(
                  new Error(
                    `Core Manager API response exceeded max size of ${this.maxResponseBytes} bytes (${method} ${apiPath})`
                  )
                )
              );
              return;
            }
            chunks.push(chunk);
          });

          res.on("end", () => {
            if (res.complete === false) {
              done(() =>
                reject(
                  new Error(
                    `Core Manager API response ended prematurely (${method} ${apiPath})`
                  )
                )
              );
              return;
            }
            const raw = Buffer.concat(chunks).toString("utf8").trim();
            const statusCode = res.statusCode ?? 0;
            let parsed: unknown = raw;
            if (raw.length > 0) {
              try {
                parsed = JSON.parse(raw);
              } catch {
                parsed = raw;
              }
            } else {
              parsed = null;
            }
            done(() => resolve({ statusCode, data: parsed as T }));
          });
        }
      );

      req.on("timeout", () => {
        req.destroy();
        done(() =>
          reject(
            new Error(
              `Core Manager API request timed out after ${this.timeoutMs}ms (${method} ${apiPath})`
            )
          )
        );
      });
      req.on("error", (err) => {
        done(() =>
          reject(new Error(`Core Manager API request failed (${method} ${apiPath}): ${err.message}`))
        );
      });

      if (payload !== undefined) {
        req.write(payload);
      }
      req.end();
    });
  }

  /**
   * Probes GET /api/v0/cores/self/access_mode once to skip unnecessary logon on open Cores
   * and give a clear error on protected Cores when no credentials were supplied.
   */
  async detectAccessMode(): Promise<"open" | "protected" | "unknown"> {
    if (this.cachedAccessMode) return this.cachedAccessMode;
    try {
      const res = await this.rawRequest<{ access_mode?: string; mode?: string } | string>(
        "GET",
        "/api/v0/cores/self/access_mode"
      );
      if (res.statusCode >= 200 && res.statusCode < 300) {
        const val =
          typeof res.data === "string"
            ? res.data.toLowerCase()
            : String(res.data?.access_mode ?? res.data?.mode ?? "").toLowerCase();
        if (val.includes("open")) {
          this.cachedAccessMode = "open";
          return "open";
        }
        if (val.includes("protected")) {
          this.cachedAccessMode = "protected";
          return "protected";
        }
      }
    } catch {
      // Fallback gracefully if endpoint is unavailable on older firmware
    }
    this.cachedAccessMode = "unknown";
    return "unknown";
  }

  async authenticate(): Promise<string> {
    if (!this.username) {
      throw new Error(
        "Core Manager Access Control is enabled ('protected' mode), but no username was provided."
      );
    }
    const res = await this.rawRequest<{ token?: string }>("POST", "/api/v0/logon", {
      username: this.username,
      password: this.password ?? "",
    });
    if (res.statusCode < 200 || res.statusCode >= 300 || !res.data?.token) {
      throw new Error(
        `Core Manager authentication failed (HTTP ${res.statusCode}): ${JSON.stringify(res.data)}`
      );
    }
    this.bearerToken = res.data.token;
    return this.bearerToken;
  }

  async logout(): Promise<void> {
    if (!this.bearerToken) return;
    try {
      await this.rawRequest("DELETE", "/api/v0/logon");
    } finally {
      this.bearerToken = null;
    }
  }

  async request<T = unknown>(
    method: string,
    apiPath: string,
    body?: unknown,
    options?: { experimentalEndpoint?: boolean }
  ): Promise<T> {
    const mode = await this.detectAccessMode();
    if (mode === "protected" && !this.username) {
      throw new Error(
        `Core at ${this.host} is in 'protected' Access Control mode. Provide username and password.`
      );
    }
    if (mode !== "open" && this.username && !this.bearerToken) {
      await this.authenticate();
    }

    let res = await this.rawRequest<T>(method, apiPath, body);

    // Retry once on HTTP 401 if credentials are available (token expired)
    if (res.statusCode === 401 && this.username) {
      this.bearerToken = null;
      await this.authenticate();
      res = await this.rawRequest<T>(method, apiPath, body);
    }

    if (res.statusCode === 404 && options?.experimentalEndpoint) {
      throw new Error(
        `Endpoint ${apiPath} is not supported on this Core firmware (HTTP 404). This endpoint is an experimental internal Core Manager API.`
      );
    }

    if (res.statusCode < 200 || res.statusCode >= 300) {
      throw new Error(
        `Core Manager API ${method} ${apiPath} failed (HTTP ${res.statusCode}): ${
          typeof res.data === "string" ? res.data : JSON.stringify(res.data)
        }`
      );
    }

    return res.data;
  }

  // --- Experimental Internal Core Manager Endpoints ---

  async getCoreInfo(): Promise<Record<string, unknown>> {
    return this.request<Record<string, unknown>>("GET", "/api/v0/cores/self", undefined, {
      experimentalEndpoint: true,
    });
  }

  async getIdMode(): Promise<{ mode: boolean }> {
    return this.request<{ mode: boolean }>("GET", "/api/v0/cores/self/config/id_mode", undefined, {
      experimentalEndpoint: true,
    });
  }

  async setIdMode(enabled: boolean): Promise<{ mode: boolean }> {
    return this.request<{ mode: boolean }>(
      "PUT",
      "/api/v0/cores/self/config/id_mode",
      { mode: enabled },
      { experimentalEndpoint: true }
    );
  }

  async getNetworkConfig(): Promise<Record<string, unknown>> {
    return this.request<Record<string, unknown>>(
      "GET",
      "/api/v0/cores/self/config/network",
      undefined,
      { experimentalEndpoint: true }
    );
  }

  async updateNetworkConfig(config: Record<string, unknown>): Promise<Record<string, unknown>> {
    return this.request<Record<string, unknown>>(
      "PUT",
      "/api/v0/cores/self/config/network",
      config,
      { experimentalEndpoint: true }
    );
  }

  // --- Documented Media Resources (/media) ---

  encodeMediaPath(mediaPath?: string): string {
    if (!mediaPath || mediaPath === "/" || mediaPath === "") {
      return "/api/v0/cores/self/media";
    }
    if (mediaPath.includes("\\") || mediaPath.includes("\0")) {
      throw new Error(`Invalid mediaPath "${mediaPath}": backslashes and null bytes are not allowed.`);
    }
    const trimmed = mediaPath.replace(/^\/+/, "").replace(/\/+$/, "");
    if (!trimmed) {
      return "/api/v0/cores/self/media";
    }
    const segments = trimmed.split("/");
    for (const seg of segments) {
      if (seg === "" || seg === "." || seg === "..") {
        throw new Error(
          `Invalid mediaPath "${mediaPath}": path traversal segments ('.', '..', or empty segments) are not allowed.`
        );
      }
    }
    const encoded = segments.map((seg) => encodeURIComponent(seg)).join("/");
    return `/api/v0/cores/self/media/${encoded}`;
  }

  async listMedia(mediaPath?: string): Promise<unknown> {
    return this.request("GET", this.encodeMediaPath(mediaPath));
  }

  async createMediaFolder(parentPath: string, folderName: string): Promise<unknown> {
    if (
      !folderName ||
      folderName.includes("/") ||
      folderName.includes("\\") ||
      folderName.includes("\0") ||
      folderName === "." ||
      folderName === ".."
    ) {
      throw new Error(`Invalid folderName "${folderName}".`);
    }
    return this.request("POST", this.encodeMediaPath(parentPath), {
      name: folderName,
    });
  }

  async deleteMedia(mediaPath: string): Promise<void> {
    const encoded = this.encodeMediaPath(mediaPath);
    if (encoded === "/api/v0/cores/self/media") {
      throw new Error(
        `Refusing to delete root /media directory (invalid mediaPath "${mediaPath}").`
      );
    }
    await this.request("DELETE", encoded);
  }

  // --- Documented Media Playlists ---

  async listPlaylists(): Promise<unknown> {
    return this.request("GET", "/api/v0/cores/self/media_playlists");
  }

  async getPlaylist(playlistId: string): Promise<unknown> {
    return this.request(
      "GET",
      `/api/v0/cores/self/media_playlists/${encodeURIComponent(playlistId)}`
    );
  }

  async createPlaylist(name: string, mediaPaths: string[] = []): Promise<unknown> {
    // Per Q-SYS Management API docs, POST /media_playlists accepts { name };
    // media items are linked afterwards via POST /media_playlists/{id}/media.
    const created = (await this.request("POST", "/api/v0/cores/self/media_playlists", {
      name,
    })) as { id?: string } | null;

    if (mediaPaths.length > 0 && created && typeof created === "object" && created.id) {
      await this.addPlaylistMedia(created.id, mediaPaths);
      return this.getPlaylist(created.id).catch(() => created);
    }

    return created;
  }

  async addPlaylistMedia(playlistId: string, mediaPaths: string[]): Promise<unknown> {
    const payload =
      mediaPaths.length === 1
        ? { path: mediaPaths[0]! }
        : mediaPaths.map((p) => ({ path: p }));
    return this.request(
      "POST",
      `/api/v0/cores/self/media_playlists/${encodeURIComponent(playlistId)}/media`,
      payload
    );
  }

  async updatePlaylist(
    playlistId: string,
    payload: { name?: string; media?: Array<{ path: string }> }
  ): Promise<unknown> {
    return this.request(
      "PUT",
      `/api/v0/cores/self/media_playlists/${encodeURIComponent(playlistId)}`,
      payload
    );
  }

  async deletePlaylist(playlistId: string): Promise<void> {
    await this.request(
      "DELETE",
      `/api/v0/cores/self/media_playlists/${encodeURIComponent(playlistId)}`
    );
  }
}
