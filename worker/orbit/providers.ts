import type { Harness, OrbitVmRow, Region, VmStatus } from "./types";

export interface CreateVmInput {
  vmId: string;
  userId: string;
  harness: Harness;
  region: Region;
  agentToken: string;
  gatewayKey: string;
  controlPlaneUrl: string;
}

export interface CreateVmResult {
  providerRef: string;
  hostname: string;
  status: VmStatus;
}

export interface SnapshotResult {
  snapshotRef: string;
}

export interface VmProvider {
  readonly name: string;
  create(input: CreateVmInput): Promise<CreateVmResult>;
  start(vm: OrbitVmRow): Promise<VmStatus>;
  stop(vm: OrbitVmRow): Promise<VmStatus>;
  restart(vm: OrbitVmRow): Promise<VmStatus>;
  destroy(vm: OrbitVmRow): Promise<void>;
  snapshot(vm: OrbitVmRow): Promise<SnapshotResult>;
  status(vm: OrbitVmRow): Promise<VmStatus>;
}

export interface ProviderEnv {
  ORBIT_PROVIDER?: string;
  HETZNER_API_TOKEN?: string;
  HETZNER_SERVER_TYPE?: string;
  HETZNER_IMAGE?: string;
  HETZNER_LOCATION_EU?: string;
  HETZNER_LOCATION_US?: string;
  HETZNER_SSH_KEY_IDS?: string;
}

const MOCK_BOOT_MS = 4_000;

function mockHostname(region: Region, vmId: string): string {
  return `orbit-${region}-${vmId.replace(/-/g, "").slice(0, 8)}.vm`;
}

/** Deterministic local/dev provider: provisioning flips to running four seconds after the last transition. */
export class MockVmProvider implements VmProvider {
  readonly name = "mock";

  async create(input: CreateVmInput): Promise<CreateVmResult> {
    return { providerRef: `mock:${input.vmId}`, hostname: mockHostname(input.region, input.vmId), status: "provisioning" };
  }

  async start(): Promise<VmStatus> {
    return "running";
  }

  async stop(): Promise<VmStatus> {
    return "stopped";
  }

  async restart(): Promise<VmStatus> {
    return "provisioning";
  }

  async destroy(): Promise<void> {}

  async snapshot(vm: OrbitVmRow): Promise<SnapshotResult> {
    return { snapshotRef: `mock-snapshot:${vm.id}:${Date.now()}` };
  }

  async status(vm: OrbitVmRow): Promise<VmStatus> {
    if (vm.status !== "provisioning") return vm.status;
    const changedAt = Date.parse(vm.updatedAt || vm.createdAt);
    return Number.isFinite(changedAt) && Date.now() - changedAt >= MOCK_BOOT_MS ? "running" : "provisioning";
  }
}

interface HetznerServer {
  id: number;
  name: string;
  status: "running" | "initializing" | "starting" | "stopping" | "off" | "deleting" | "migrating" | "rebuilding" | "unknown";
  public_net?: { ipv4?: { ip?: string } };
}

interface HetznerServerResponse {
  server?: HetznerServer;
}

interface HetznerImageResponse {
  image?: { id: number; type?: string };
}

/**
 * Hetzner Cloud provider. The golden image must already contain orbitd and a systemd unit that reads
 * /etc/orbit/orbitd.env. Required/optional environment:
 *   HETZNER_API_TOKEN (required when ORBIT_PROVIDER=hetzner)
 *   HETZNER_SERVER_TYPE (default cx23), HETZNER_IMAGE (default ubuntu-24.04; use the golden image in production)
 *   HETZNER_LOCATION_EU (default fsn1), HETZNER_LOCATION_US (default ash)
 *   HETZNER_SSH_KEY_IDS (optional comma-separated key IDs/names for emergency access)
 */
export class HetznerVmProvider implements VmProvider {
  readonly name = "hetzner";
  private readonly api = "https://api.hetzner.cloud/v1";

  constructor(private readonly env: ProviderEnv) {}

  private token(): string {
    const token = this.env.HETZNER_API_TOKEN?.trim();
    if (!token) throw new Error("HETZNER_API_TOKEN is required when ORBIT_PROVIDER=hetzner");
    return token;
  }

  private async request<T>(path: string, init: RequestInit = {}): Promise<T> {
    const res = await fetch(`${this.api}${path}`, {
      ...init,
      headers: {
        authorization: `Bearer ${this.token()}`,
        "content-type": "application/json",
        ...(init.headers || {}),
      },
    });
    if (!res.ok) {
      const text = await res.text().catch(() => "");
      throw new Error(`Hetzner API ${res.status}: ${text.slice(0, 240)}`);
    }
    if (res.status === 204) return {} as T;
    return (await res.json()) as T;
  }

  private cloudInit(input: CreateVmInput): string {
    const lines = [
      "#cloud-config",
      "write_files:",
      "  - path: /etc/orbit/orbitd.env",
      "    permissions: '0600'",
      "    content: |",
      `      ORBIT_VM_ID=${input.vmId}`,
      // Names must match what orbitd reads (orbitd/cmd/orbitd/main.go).
      `      ORBIT_CONTROL_URL=${input.controlPlaneUrl}`,
      `      ORBIT_VM_TOKEN=${input.agentToken}`,
      `      ALBIREO_BASE_URL=${input.controlPlaneUrl}`,
      `      ALBIREO_VM_KEY=${input.gatewayKey}`,
      `      ORBIT_HARNESS=${input.harness}`,
      "      ORBIT_STATE_DIR=/var/lib/orbitd",
      "  - path: /usr/local/sbin/orbit-block-metadata",
      "    permissions: '0755'",
      "    content: |",
      "      #!/bin/sh",
      "      set -eu",
      "      if command -v iptables >/dev/null 2>&1; then",
      "        if iptables -C OUTPUT -d 169.254.169.254 -m owner --uid-owner orbit -j REJECT 2>/dev/null; then exit 0; fi",
      "        if iptables -A OUTPUT -d 169.254.169.254 -m owner --uid-owner orbit -j REJECT 2>/dev/null; then exit 0; fi",
      "      fi",
      "      if command -v nft >/dev/null 2>&1; then",
      "        nft add table inet orbit-filter 2>/dev/null || true",
      "        nft add chain inet orbit-filter output '{ type filter hook output priority 0; policy accept; }' 2>/dev/null || true",
      "        ORBIT_UID=$(id -u orbit)",
      "        nft list chain inet orbit-filter output 2>/dev/null | grep -q '169.254.169.254' || nft add rule inet orbit-filter output ip daddr 169.254.169.254 meta skuid \"$ORBIT_UID\" counter reject",
      "        exit 0",
      "      fi",
      "      echo \"orbit metadata firewall unavailable\" >&2",
      "      exit 1",
      "runcmd:",
      "  - mkdir -p /etc/orbit /var/lib/orbitd /workspace",
      "  - chown orbit:orbit /var/lib/orbitd /workspace || true",
      "  - chmod 700 /var/lib/orbitd",
      "  - /usr/local/sbin/orbit-block-metadata",
      "  - systemctl daemon-reload || true",
      "  - systemctl enable --now orbitd || systemctl restart orbitd || true",
    ];
    return lines.join("\n");
  }

  async create(input: CreateVmInput): Promise<CreateVmResult> {
    const hostname = mockHostname(input.region, input.vmId);
    const location = input.region === "eu"
      ? this.env.HETZNER_LOCATION_EU || "fsn1"
      : this.env.HETZNER_LOCATION_US || "ash";
    const sshKeys = (this.env.HETZNER_SSH_KEY_IDS || "")
      .split(",")
      .map((v) => v.trim())
      .filter(Boolean)
      .map((v) => (/^\d+$/.test(v) ? Number(v) : v));
    const payload = {
      name: hostname.replace(/\.vm$/, ""),
      server_type: this.env.HETZNER_SERVER_TYPE || "cx23",
      image: this.env.HETZNER_IMAGE || "ubuntu-24.04",
      location,
      user_data: this.cloudInit(input),
      labels: { orbit: "true", orbit_user: input.userId, orbit_vm: input.vmId, harness: input.harness },
      ...(sshKeys.length ? { ssh_keys: sshKeys } : {}),
    };
    const out = await this.request<HetznerServerResponse>("/servers", { method: "POST", body: JSON.stringify(payload) });
    if (!out.server?.id) throw new Error("Hetzner API did not return a server id");
    return { providerRef: String(out.server.id), hostname, status: "provisioning" };
  }

  private async action(vm: OrbitVmRow, action: string): Promise<void> {
    if (!vm.providerRef) throw new Error("VM has no Hetzner server id");
    await this.request(`/servers/${encodeURIComponent(vm.providerRef)}/actions/${action}`, { method: "POST", body: "{}" });
  }

  async start(vm: OrbitVmRow): Promise<VmStatus> {
    await this.action(vm, "poweron");
    return "provisioning";
  }

  async stop(vm: OrbitVmRow): Promise<VmStatus> {
    await this.action(vm, "shutdown");
    return "stopped";
  }

  async restart(vm: OrbitVmRow): Promise<VmStatus> {
    await this.action(vm, "reboot");
    return "provisioning";
  }

  async destroy(vm: OrbitVmRow): Promise<void> {
    if (!vm.providerRef) return;
    try {
      await this.request(`/servers/${encodeURIComponent(vm.providerRef)}`, { method: "DELETE" });
    } catch (err) {
      if (err instanceof Error && err.message.startsWith("Hetzner API 404")) return;
      throw err;
    }
  }

  async snapshot(vm: OrbitVmRow): Promise<SnapshotResult> {
    if (!vm.providerRef) throw new Error("VM has no Hetzner server id");
    const out = await this.request<HetznerImageResponse>(
      `/servers/${encodeURIComponent(vm.providerRef)}/actions/create_image`,
      { method: "POST", body: JSON.stringify({ type: "snapshot", description: `orbit-${vm.id}-${Date.now()}` }) },
    );
    if (!out.image?.id) throw new Error("Hetzner API did not return a snapshot id");
    return { snapshotRef: String(out.image.id) };
  }

  async status(vm: OrbitVmRow): Promise<VmStatus> {
    if (!vm.providerRef) return "error";
    const out = await this.request<HetznerServerResponse>(`/servers/${encodeURIComponent(vm.providerRef)}`);
    switch (out.server?.status) {
      case "running": return "running";
      case "off": return "stopped";
      case "initializing":
      case "starting":
      case "stopping":
      case "migrating":
      case "rebuilding":
        return "provisioning";
      default:
        return "error";
    }
  }
}

export function providerByName(name: string, env: ProviderEnv): VmProvider {
  if (name === "mock") return new MockVmProvider();
  if (name === "hetzner") return new HetznerVmProvider(env);
  throw new Error(`Unknown ORBIT_PROVIDER: ${name}`);
}

export function providerForEnv(env: ProviderEnv): VmProvider {
  return providerByName(env.ORBIT_PROVIDER || "mock", env);
}

export function providerForVm(vm: OrbitVmRow, env: ProviderEnv): VmProvider {
  return providerByName(vm.provider || env.ORBIT_PROVIDER || "mock", env);
}
