import express, { Express, NextFunction, Request, Response } from 'express';
import { AgentAction, AgentMessage, AgentState } from '../../common/AgentEvents';

const HEARTBEAT_INTERVAL = 25000;

/**
 * What the agents do, for the people in front of the web interface: a live feed of their actions
 * (GET api/agent/events, server-sent events) and the switch that stops them (POST api/agent/stop | resume).
 */
export class AgentHub {
    private static clients: Set<Response> = new Set();
    private static stopped = false;
    private static lastAction?: AgentAction;
    private static heartbeatId?: NodeJS.Timeout;

    public static register(app: Express, base: string): void {
        const router = express.Router();
        router.get('/events', this.onEvents);
        router.get('/state', (_req: Request, res: Response) => {
            res.json(this.getState());
        });
        router.post('/stop', this.sameOriginOnly, (_req: Request, res: Response) => {
            this.setStopped(true);
            res.json(this.getState());
        });
        router.post('/resume', this.sameOriginOnly, (_req: Request, res: Response) => {
            this.setStopped(false);
            res.json(this.getState());
        });
        app.use(`${base}api/agent`, router);
    }

    // Like the rest of the web interface there is no authorization, but another site must not press the buttons
    public static sameOriginOnly = (req: Request, res: Response, next: NextFunction): void => {
        const { origin, host } = req.headers;
        if (origin) {
            let originHost = '';
            try {
                originHost = new URL(origin).host;
            } catch (error: any) {
                // "null" and other opaque origins
            }
            if (originHost !== host) {
                res.status(403).json({ error: 'Forbidden origin' });
                return;
            }
        }
        next();
    };

    private static onEvents = (req: Request, res: Response): void => {
        res.set({
            'Content-Type': 'text/event-stream',
            'Cache-Control': 'no-cache, no-transform',
            Connection: 'keep-alive',
            // nginx would hold the events back
            'X-Accel-Buffering': 'no',
        });
        res.flushHeaders();
        AgentHub.clients.add(res);
        AgentHub.write(res, { type: 'state', state: AgentHub.getState() });
        req.on('close', () => {
            AgentHub.clients.delete(res);
        });
        if (!AgentHub.heartbeatId) {
            AgentHub.heartbeatId = setInterval(() => {
                AgentHub.clients.forEach((client) => client.write(': ping\n\n'));
            }, HEARTBEAT_INTERVAL);
            AgentHub.heartbeatId.unref();
        }
    };

    private static write(res: Response, message: AgentMessage): void {
        res.write(`data: ${JSON.stringify(message)}\n\n`);
    }

    private static broadcast(message: AgentMessage): void {
        this.clients.forEach((client) => this.write(client, message));
    }

    public static getState(): AgentState {
        const { stopped, lastAction } = this;
        return {
            stopped,
            // An age, not a date: the clock of the browser may differ
            lastActionAge: lastAction ? Date.now() - lastAction.time : undefined,
            lastAction,
        };
    }

    public static setStopped(stopped: boolean): void {
        if (this.stopped === stopped) {
            return;
        }
        this.stopped = stopped;
        console.log(
            '[MCP]',
            stopped ? 'Agents stopped from the web interface' : 'Agents resumed from the web interface',
        );
        this.broadcast({ type: 'state', state: this.getState() });
    }

    public static isStopped(): boolean {
        return this.stopped;
    }

    public static assertRunning(): void {
        if (this.stopped) {
            throw Error(
                'The user pressed Stop in the ws-scrcpy web interface: do not act on the devices. ' +
                    'Tell the user, and wait until they press Resume there.',
            );
        }
    }

    public static emitAction(action: Omit<AgentAction, 'time'>): void {
        this.lastAction = { ...action, time: Date.now() };
        this.broadcast({ type: 'action', action: this.lastAction });
    }
}
