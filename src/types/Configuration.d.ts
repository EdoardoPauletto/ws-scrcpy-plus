import * as https from 'https';

export type OperatingSystem = 'android' | 'ios';

export interface HostItem {
    type: OperatingSystem;
    secure: boolean;
    hostname: string;
    port: number;
    pathname?: string;
    useProxy?: boolean;
}

export interface HostsItem {
    type: OperatingSystem | OperatingSystem[];
    secure: boolean;
    hostname: string;
    port: number;
    pathname?: string;
    useProxy?: boolean;
}

export type ExtendedServerOption = https.ServerOptions & {
    certPath?: string;
    keyPath?: string;
};

export interface ServerItem {
    secure: boolean;
    port: number;
    options?: ExtendedServerOption;
    redirectToSecure?:
        | {
              port?: number;
              host?: string;
          }
        | boolean;
}

export interface McpConfiguration {
    // Expose the MCP endpoint (<pathname>mcp) to AI agents. Default: false (or WS_SCRCPY_MCP=1)
    enabled?: boolean;
    // When set, clients must send "Authorization: Bearer <token>" (or WS_SCRCPY_MCP_TOKEN)
    token?: string;
    // Offer the "shell" tool (any adb shell command). Default: true
    shell?: boolean;
    // Where the macros are stored (or WS_SCRCPY_MACROS_DIR). Default: ~/.ws-scrcpy/macros
    macrosDir?: string;
}

// The configuration file must contain a single object with this structure
export interface Configuration {
    server?: ServerItem[];
    runApplTracker?: boolean;
    announceApplTracker?: boolean;
    runGoogTracker?: boolean;
    announceGoogTracker?: boolean;
    remoteHostList?: HostsItem[];
    mcp?: McpConfiguration;
}
