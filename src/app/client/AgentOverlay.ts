import '../../style/agent.css';
import { AgentAction, AgentMessage, AgentState } from '../../common/AgentEvents';

// How long the banner stays after the last action of an agent
const ACTIVE_TIME = 90 * 1000;
const TAP_TIME = 900;

type StreamTarget = {
    udid: string;
    getDisplayId: () => number;
    layer: HTMLElement;
    // Its intrinsic size is the one of the video, letterboxed in the element
    video: HTMLCanvasElement;
};

/**
 * Shows what the AI agents (MCP) are doing: a banner with a Stop button on every page, and their taps and
 * swipes drawn over the stream of the display they act on.
 */
export class AgentOverlay {
    private static started = false;
    private static apiUrl: URL;
    private static banner: HTMLElement;
    private static text: HTMLElement;
    private static button: HTMLButtonElement;
    private static stopped = false;
    private static hideTimeoutId?: number;
    private static targets: Set<StreamTarget> = new Set();

    public static start(): void {
        if (this.started || typeof EventSource === 'undefined') {
            return;
        }
        this.started = true;
        // Relative to the root of the app, also on a link page (<base href>)
        this.apiUrl = new URL('api/agent/', document.baseURI);
        this.createBanner();
        const source = new EventSource(new URL('events', this.apiUrl).toString());
        source.onmessage = (event: MessageEvent) => {
            let message: AgentMessage;
            try {
                message = JSON.parse(event.data);
            } catch (error: any) {
                return;
            }
            if (message.type === 'state') {
                this.onState(message.state);
            } else {
                this.onAction(message.action);
            }
        };
        // A server without the MCP endpoint answers 404: the browser does not retry
    }

    private static createBanner(): void {
        const banner = (this.banner = document.createElement('div'));
        banner.className = 'agent-banner';
        banner.hidden = true;
        const dot = document.createElement('span');
        dot.className = 'agent-dot';
        const text = (this.text = document.createElement('span'));
        text.className = 'agent-text';
        const button = (this.button = document.createElement('button'));
        button.className = 'agent-button';
        button.onclick = () => {
            const command = this.stopped ? 'resume' : 'stop';
            button.disabled = true;
            this.request(command)
                .then((state) => this.onState(state))
                .catch((error: Error) => {
                    // Never look as if it had worked: the agents are still in the previous state
                    console.error('[AgentOverlay]', error.message);
                    this.text.innerText = `Could not ${command} the agents: ${error.message}`;
                    this.show(0);
                })
                .then(() => {
                    button.disabled = false;
                });
        };
        banner.appendChild(dot);
        banner.appendChild(text);
        banner.appendChild(button);
        document.body.appendChild(banner);
    }

    private static async request(command: 'stop' | 'resume'): Promise<AgentState> {
        const response = await fetch(new URL(command, this.apiUrl).toString(), { method: 'POST' });
        const body = await response.json().catch(() => undefined);
        if (!response.ok || !body || typeof body.stopped !== 'boolean') {
            throw Error((body && body.error) || `HTTP ${response.status}`);
        }
        return body;
    }

    private static describe(action: AgentAction): string {
        return `Agent on ${action.device}${action.displayId ? ` (display ${action.displayId})` : ''}: ${action.label}`;
    }

    private static onState(state: AgentState): void {
        this.stopped = state.stopped;
        this.banner.classList.toggle('stopped', state.stopped);
        this.button.innerText = state.stopped ? 'Resume' : 'Stop';
        if (state.stopped) {
            this.text.innerText = 'Agents stopped';
            this.show(0);
            return;
        }
        const { lastAction, lastActionAge } = state;
        if (lastAction && typeof lastActionAge === 'number' && lastActionAge < ACTIVE_TIME) {
            this.text.innerText = this.describe(lastAction);
            this.show(ACTIVE_TIME - lastActionAge);
        } else {
            this.banner.hidden = true;
        }
    }

    private static onAction(action: AgentAction): void {
        if (!this.stopped) {
            this.text.innerText = this.describe(action);
            this.show(ACTIVE_TIME);
        }
        this.targets.forEach((target) => {
            if (target.udid === action.udid && target.getDisplayId() === action.displayId) {
                this.draw(target, action);
            }
        });
    }

    // time = 0: until further notice
    private static show(time: number): void {
        this.banner.hidden = false;
        if (this.hideTimeoutId) {
            window.clearTimeout(this.hideTimeoutId);
            this.hideTimeoutId = undefined;
        }
        if (time > 0) {
            this.hideTimeoutId = window.setTimeout(() => {
                this.banner.hidden = true;
            }, time);
        }
    }

    public static attachStream(
        udid: string,
        getDisplayId: () => number,
        parent: HTMLElement,
        video: HTMLCanvasElement,
    ): void {
        const layer = document.createElement('div');
        layer.className = 'agent-touch-layer';
        parent.appendChild(layer);
        this.targets.add({ udid, getDisplayId, layer, video });
    }

    // Where the picture is inside its element (object-fit: contain)
    private static getPictureRect(video: HTMLCanvasElement): {
        left: number;
        top: number;
        width: number;
        height: number;
    } {
        const { clientWidth, clientHeight, width, height } = video;
        if (!width || !height) {
            return { left: 0, top: 0, width: clientWidth, height: clientHeight };
        }
        const scale = Math.min(clientWidth / width, clientHeight / height);
        const position = getComputedStyle(video).objectPosition.split(' ');
        const share = (value: string | undefined): number => {
            const percent = parseFloat(value || '50');
            return isNaN(percent) ? 0.5 : percent / 100;
        };
        return {
            left: video.offsetLeft + (clientWidth - width * scale) * share(position[0]),
            top: video.offsetTop + (clientHeight - height * scale) * share(position[1]),
            width: width * scale,
            height: height * scale,
        };
    }

    private static draw(target: StreamTarget, action: AgentAction): void {
        const { x, y, x2, y2, width, height } = action;
        if (x === undefined || y === undefined || !width || !height) {
            return;
        }
        const rect = this.getPictureRect(target.video);
        const toPx = (px: number, py: number): [number, number] => {
            return [rect.left + (px / width) * rect.width, rect.top + (py / height) * rect.height];
        };
        const [left, top] = toPx(x, y);
        const mark = document.createElement('div');
        mark.className = 'agent-touch';
        mark.style.left = `${left}px`;
        mark.style.top = `${top}px`;
        target.layer.appendChild(mark);
        let time = Math.max(TAP_TIME, action.duration || 0);
        if (action.kind === 'swipe' && x2 !== undefined && y2 !== undefined) {
            const [endLeft, endTop] = toPx(x2, y2);
            const duration = Math.max(300, action.duration || 0);
            mark.classList.add('swipe');
            mark.animate(
                [
                    { transform: 'translate(-50%, -50%)' },
                    { transform: `translate(calc(-50% + ${endLeft - left}px), calc(-50% + ${endTop - top}px))` },
                ],
                { duration, easing: 'ease-in-out', fill: 'forwards' },
            );
            time = duration + 400;
        }
        window.setTimeout(() => {
            mark.remove();
        }, time);
    }
}
