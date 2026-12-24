import { Device } from './Device';
import { DeviceStats } from '../../common/DeviceStats';

// Only reads, without root. Each part starts with a "@name" line, so that a part missing on a device
// (old toolbox, SELinux) does not shift the others.
const COMMAND = [
    'echo @stat; head -n 1 /proc/stat',
    'echo @cores; ls -d /sys/devices/system/cpu/cpu[0-9]* | wc -l',
    'echo @mem; grep -E "^(MemTotal|MemAvailable):" /proc/meminfo',
    'echo @uptime; cat /proc/uptime',
    'echo @df; df -k /data | tail -n 1',
    'echo @external; df -k /storage/*-* 2>/dev/null',
    'echo @net; grep -E "^ *(wlan|eth)[0-9]+:" /proc/net/dev',
    'echo @battery; dumpsys battery | grep -E "^ *(AC powered|USB powered|Wireless powered|level|status|temperature):"',
    // One process for all the sensors; where the shell user may not read them, the thermal service (Android 10+)
    'echo @thermal; cd /sys/class/thermal; t=$(grep -H . thermal_zone*/type thermal_zone*/temp 2>/dev/null); echo "$t"',
    'echo @hal; case "$t" in */temp:*) ;; *) dumpsys thermalservice | sed -n "/^Current temperatures/,/^Current cooling/p";; esac',
    'echo @end',
].join('; ');
const TIMEOUT = 10000;
// Several clients polling the same device share one reading, also when they ask every second
const CACHE_TTL = 900;
const CPU_SENSOR_RE = /cpu|mngs|apollo|big|little|cluster|soc/i;
const BATTERY_CHARGING = '2';
// android.os.Temperature.TYPE_CPU
const HAL_CPU_RE = /^Temperature\{mValue=(-?[\d.]+), mType=0,/;

type Sections = Record<string, string[]>;
type Reading = { time: number; pending: boolean; stats: Promise<DeviceStats> };

/**
 * Load of a device (CPU, memory, storage, network, battery, temperature), for dashboards and monitoring.
 */
export class StatsReader {
    private static readings: Map<string, Reading> = new Map();

    public static read(device: Device): Promise<DeviceStats> {
        const cached = this.readings.get(device.udid);
        if (cached && (cached.pending || Date.now() - cached.time < CACHE_TTL)) {
            return cached.stats;
        }
        const reading: Reading = { time: Date.now(), pending: true, stats: this.readDevice(device) };
        this.readings.set(device.udid, reading);
        reading.stats.then(
            () => {
                reading.pending = false;
            },
            () => {
                // A failure is not kept: the next request tries again
                if (this.readings.get(device.udid) === reading) {
                    this.readings.delete(device.udid);
                }
            },
        );
        return reading.stats;
    }

    private static async readDevice(device: Device): Promise<DeviceStats> {
        let timeoutId: NodeJS.Timeout | undefined;
        const timeout = new Promise<string>((_resolve, reject) => {
            timeoutId = setTimeout(() => reject(Error('The device did not answer in time')), TIMEOUT);
        });
        try {
            const output = await Promise.race([device.runShellCommandAdbKit(COMMAND), timeout]);
            if (!/^@end\s*$/m.test(output)) {
                throw Error('Incomplete answer from the device');
            }
            const { udid, descriptor } = device;
            return {
                udid,
                model: descriptor['ro.product.model'],
                android: descriptor['ro.build.version.release'],
                ...this.parse(output),
            };
        } finally {
            if (timeoutId) {
                clearTimeout(timeoutId);
            }
        }
    }

    public static parse(output: string): Omit<DeviceStats, 'udid' | 'model' | 'android'> {
        const sections = this.split(output);
        const get = (name: string): string[] => sections[name] || [];
        return {
            uptime: this.int((get('uptime')[0] || '').split(' ')[0]),
            cpu: { cores: this.int(get('cores')[0]), ...this.parseCpu(get('stat')[0]) },
            memory: this.parseMemory(get('mem')),
            storage: this.parseStorage(get('df')),
            external: this.parseStorage(get('external').filter((line) => line.includes('/storage/'))),
            network: this.parseNetwork(get('net')),
            battery: this.parseBattery(get('battery')),
            cpuTemperature: this.parseThermal(get('thermal')) ?? this.parseHal(get('hal')),
        };
    }

    private static split(output: string): Sections {
        const sections: Sections = {};
        let current: string[] | undefined;
        output.split(/\r?\n/).forEach((line) => {
            const header = line.match(/^@([a-z]+)\s*$/);
            if (header) {
                current = sections[header[1]] = [];
            } else if (current && line.trim()) {
                current.push(line.trim());
            }
        });
        return sections;
    }

    private static int(value: string | undefined): number | null {
        const parsed = parseInt(value || '', 10);
        return isNaN(parsed) ? null : parsed;
    }

    // cpu user nice system idle iowait irq softirq steal guest guest_nice (guest is already part of user)
    private static parseCpu(line = ''): { busy: number | null; total: number | null } {
        const fields = line.split(/\s+/);
        const ticks = fields.slice(1, 9).map((value) => parseInt(value, 10));
        if (fields[0] !== 'cpu' || ticks.length < 4 || ticks.some(isNaN)) {
            return { busy: null, total: null };
        }
        const total = ticks.reduce((sum, value) => sum + value, 0);
        return { busy: total - ticks[3] - (ticks[4] || 0), total };
    }

    private static parseMemory(lines: string[]): { total: number | null; available: number | null } {
        const find = (name: string): number | null => {
            const line = lines.find((item) => item.startsWith(`${name}:`));
            const kib = this.int(line && line.split(/\s+/)[1]);
            return kib === null ? null : kib * 1024;
        };
        return { total: find('MemTotal'), available: find('MemAvailable') };
    }

    private static parseStorage(lines: string[]): { total: number | null; used: number | null } {
        const match = (lines[0] || '').match(/\s(\d+)\s+(\d+)\s+(\d+)\s+\d+%/);
        if (!match) {
            return { total: null, used: null };
        }
        const used = parseInt(match[2], 10) * 1024;
        return { total: used + parseInt(match[3], 10) * 1024, used };
    }

    private static parseNetwork(lines: string[]): { received: number | null; sent: number | null } {
        let best: { received: number | null; sent: number | null } = { received: null, sent: null };
        let most = -1;
        lines.forEach((line) => {
            const fields = line
                .slice(line.indexOf(':') + 1)
                .trim()
                .split(/\s+/);
            const received = parseInt(fields[0], 10);
            const sent = parseInt(fields[8], 10);
            if (received + sent > most) {
                most = received + sent;
                best = { received, sent };
            }
        });
        return best;
    }

    private static parseBattery(lines: string[]): DeviceStats['battery'] {
        const values: Record<string, string> = {};
        lines.forEach((line) => {
            const index = line.indexOf(':');
            values[line.slice(0, index)] = line.slice(index + 1).trim();
        });
        const level = this.int(values['level']);
        if (level === null) {
            return { level: null, charging: null, plugged: null, temperature: null };
        }
        const tenths = this.int(values['temperature']);
        return {
            level,
            charging: values['status'] === BATTERY_CHARGING,
            plugged: ['AC', 'USB', 'Wireless'].some((source) => values[`${source} powered`] === 'true'),
            temperature: tenths === null ? null : tenths / 10,
        };
    }

    // "thermal_zone0/type:<sensor>" and "thermal_zone0/temp:<value>", in degrees or thousandths of a degree
    private static parseThermal(lines: string[]): number | null {
        const zones: Record<string, { type?: string; temp?: string }> = {};
        lines.forEach((line) => {
            const match = line.match(/^(thermal_zone\d+)\/(type|temp):(.*)$/);
            if (match) {
                const zone = (zones[match[1]] = zones[match[1]] || {});
                zone[match[2] as 'type' | 'temp'] = match[3].trim();
            }
        });
        return this.hottest(
            Object.values(zones)
                .filter(({ type }) => !!type && CPU_SENSOR_RE.test(type))
                .map(({ temp }) => {
                    const value = parseInt(temp || '', 10);
                    return Math.abs(value) >= 1000 ? value / 1000 : value;
                }),
        );
    }

    // "Temperature{mValue=28.4, mType=0, mName=AP, mStatus=0}"
    private static parseHal(lines: string[]): number | null {
        return this.hottest(lines.map((line) => parseFloat((line.match(HAL_CPU_RE) || [])[1])));
    }

    private static hottest(temperatures: number[]): number | null {
        const valid = temperatures.filter((value) => value > 0 && value < 130);
        return valid.length ? Math.max(...valid) : null;
    }
}
