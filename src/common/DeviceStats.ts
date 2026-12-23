// The response of GET api/goog/devices/<device>/stats. What the device does not tell is null.
export type DeviceStats = {
    udid: string;
    model: string;
    android: string;
    // Seconds since boot
    uptime: number | null;
    // Counters since boot, in ticks: the load is the difference of `busy` over the one of `total` between two requests
    cpu: { cores: number | null; busy: number | null; total: number | null };
    // Bytes
    memory: { total: number | null; available: number | null };
    // Bytes of the /data partition, without the blocks reserved to the system
    storage: { total: number | null; used: number | null };
    // Bytes since boot on the Wi-Fi or Ethernet interface with more traffic
    network: { received: number | null; sent: number | null };
    // Degrees Celsius
    battery: { level: number | null; charging: boolean | null; plugged: boolean | null; temperature: number | null };
    // The hottest CPU sensor, in degrees Celsius; many devices do not let the shell user read it
    cpuTemperature: number | null;
};
