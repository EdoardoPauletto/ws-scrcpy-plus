// The feed of what the AI agents (MCP) do on the devices, shown by the web interface

export type AgentAction = {
    udid: string;
    // Model of the device, for people
    device: string;
    displayId: number;
    kind: 'tap' | 'swipe' | 'key' | 'text' | 'app' | 'display';
    // What is shown in the banner, e.g. `tap "Settings"`
    label: string;
    // Position(s) in pixels of a display of that size
    x?: number;
    y?: number;
    x2?: number;
    y2?: number;
    width?: number;
    height?: number;
    duration?: number;
    time: number;
};

export type AgentState = {
    // The user stopped the agents: the tools that act are refused
    stopped: boolean;
    lastActionAge?: number;
    lastAction?: AgentAction;
};

export type AgentMessage = { type: 'action'; action: AgentAction } | { type: 'state'; state: AgentState };
