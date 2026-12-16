import http from "node:http";
import https from "node:https";

export interface CoreManagerApiOptions {
  host: string;
  port?: number;
  scheme?: "https" | "http";
  username?: string;
  password?: string;
  /** Q-SYS Cores ship with self-signed device certificates; default false to allow self-signed TLS. */
  rejectUnauthorized?: boolean;
  timeoutMs?: number;
}

export interface CoreManagerResponse<T = unknown> {
  statusCode: number;
  data: T;
}

/**
 * HTTP/HTTPS client for the Q-SYS Core Manager Management API (/api/v0/...).
 * Handles self-signed Core TLS certificates, required Host header, and Bearer token lifecycle.
 */
export class CoreManagerApiClient {
  readonly host: string;
  readonly port: number;
  readonly scheme: "https" | "http";
  private readonly username?: string;
  private readonly password?: string;
  private readonly rejectUnauthorized: boolean;
  private readonly timeoutMs: number;
  private bearerToken: string | null = null;

  constructor(options: CoreManagerApiOptions) {
    this.host = options.host;
    this.scheme = options.scheme ?? "https";
    this.port = options.port ?? (this.scheme === "https" ? 443 : 80);
    this.username = options.username;
    this.password = options.password;
    this.rejectUnauthorized = options.rejectUnauthorized ?? false;
    this.timeoutMs = options.timeoutMs ?? 10_000;
  }

  private rawRequest<T = unknown>(
    method: string,
    apiPath: string,
    body?: unknown,
    extraHeaders: Record<string, string> = {}
  ): Promise<CoreManagerResponse<T>> {
    return new Promise((resolve, reject) => {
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
          timeout: this.timeoutMs,
          ...(this.scheme === "https"
            ? { rejectUnauthorized: this.rejectUnauthorized }
            : {}),
        },
        (res) => {
          const chunks: Buffer[] = [];
          res.on("data", (chunk: Buffer) => chunks.push(chunk));
          res.on("end", () => {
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
            resolve({ statusCode, data: parsed as T });
          });
        }
      );

      req.on("timeout", () => {
        req.destroy(new Error(`Core Manager API request timed out after ${this.timeoutMs}ms (${method} ${apiPath})`));
      });
      req.on("error", (err) => {
        reject(new Error(`Core Manager API request failed (${method} ${apiPath}): ${err.message}`));
      });

      if (payload !== undefined) {
        req.write(payload);
      }
      req.end();
    });
  }

  async authenticate(): Promise<string> {
    if (!this.username) {
      throw new Error("Core requires Access Control authentication, but no username was provided.");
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
    body?: unknown
  ): Promise<T> {
    // Proactively authenticate if credentials are configured and we don't have a token yet
    if (this.username && !this.bearerToken) {
      await this.authenticate();
    }

    let res = await this.rawRequest<T>(method, apiPath, body);

    // Retry once on HTTP 401 if credentials are available (token expired)
    if (res.statusCode === 401 && this.username) {
      this.bearerToken = null;
      await this.authenticate();
      res = await this.rawRequest<T>(method, apiPath, body);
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

  // --- Core System & Identification ---

  async getCoreInfo(): Promise<Record<string, unknown>> {
    return this.request<Record<string, unknown>>("GET", "/api/v0/cores/self");
  }

  async getIdMode(): Promise<{ mode: boolean }> {
    return this.request<{ mode: boolean }>("GET", "/api/v0/cores/self/config/id_mode");
  }

  async setIdMode(enabled: boolean): Promise<{ mode: boolean }> {
    return this.request<{ mode: boolean }>("PUT", "/api/v0/cores/self/config/id_mode", {
      mode: enabled,
    });
  }

  // --- Network Configuration ---

  async getNetworkConfig(): Promise<Record<string, unknown>> {
    return this.request<Record<string, unknown>>("GET", "/api/v0/cores/self/config/network");
  }

  async updateNetworkConfig(config: Record<string, unknown>): Promise<Record<string, unknown>> {
    return this.request<Record<string, unknown>>("PUT", "/api/v0/cores/self/config/network", config);
  }

  // --- Media Resources (/media) ---

  private encodeMediaPath(mediaPath?: string): string {
    if (!mediaPath || mediaPath === "/" || mediaPath === "") {
      return "/api/v0/cores/self/media";
    }
    const clean = mediaPath.replace(/^\/+/, "");
    const encoded = clean
      .split("/")
      .map((seg) => encodeURIComponent(seg))
      .join("/");
    return `/api/v0/cores/self/media/${encoded}`;
  }

  async listMedia(mediaPath?: string): Promise<unknown> {
    return this.request("GET", this.encodeMediaPath(mediaPath));
  }

  async createMediaFolder(parentPath: string, folderName: string): Promise<unknown> {
    return this.request("POST", this.encodeMediaPath(parentPath), {
      type: "folder",
      name: folderName,
    });
  }

  async deleteMedia(mediaPath: string): Promise<void> {
    await this.request("DELETE", this.encodeMediaPath(mediaPath));
  }

  // --- Media Playlists ---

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
    return this.request("POST", "/api/v0/cores/self/media_playlists", {
      name,
      media: mediaPaths.map((p) => ({ path: p })),
    });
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
