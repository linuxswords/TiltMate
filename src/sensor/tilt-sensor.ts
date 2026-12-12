const THRESHOLD_LOW = 12;
const THRESHOLD_MEDIUM = 6;
const THRESHOLD_HIGH = 3;
const ALPHA = 0.8;

const FLAT_Z_THRESHOLD = 6.5; // out of ~9.8; phone is flat if |z| exceeds this

export type TiltCallback = (degree: number) => void;
// flat:     lying on its back (table mode)
// edge:     standing on its long edge, e.g. on the seesaw (tilt mode)
// portrait: standing on its short edge / held upright in the hand (table mode)
export type Posture = 'flat' | 'edge' | 'portrait';
export type PostureCallback = (posture: Posture, gravityX: number) => void;

// Once on its long edge, stay there until the phone is rotated well past
// 45° (≈55°), so large seesaw tilts don't flip into portrait.
const EDGE_HYSTERESIS = 1.4;

// Generic Sensor API types (not in all TS libs)
interface AccelerometerReading {
  x: number | null;
  y: number | null;
  z: number | null;
}

interface GenericSensor extends EventTarget {
  start(): void;
  stop(): void;
  addEventListener(type: 'reading', listener: () => void): void;
  addEventListener(type: 'error', listener: (e: { error: DOMException }) => void): void;
}

type SensorBackend = 'devicemotion' | 'accelerometer' | 'none';

export class TiltSensor {
  private gravity: [number, number, number] | null = null;
  private threshold = THRESHOLD_MEDIUM;
  private callback: TiltCallback | null = null;
  private postureCallback: PostureCallback | null = null;
  private currentPosture: Posture | null = null;
  private pendingPosture: Posture | null = null;
  private postureTimer = 0;
  private listening = false;
  private permissionGranted = false;
  private backend: SensorBackend = 'none';
  private accelerometer: (GenericSensor & AccelerometerReading) | null = null;
  private lastTiltDeg = 0;
  private sampleCount = 0;

  getDebugInfo() {
    return {
      backend: this.backend,
      permission: this.permissionGranted,
      listening: this.listening,
      samples: this.sampleCount,
      gravity: this.gravity ? this.gravity.map((v) => v.toFixed(1)).join(' / ') : 'none',
      posture: this.currentPosture,
      pending: this.pendingPosture,
      tiltDeg: this.lastTiltDeg,
      threshold: this.threshold,
    };
  }

  constructor() {
    if ('DeviceMotionEvent' in window) {
      this.backend = 'devicemotion';
    } else if ('GravitySensor' in window || 'Accelerometer' in window) {
      this.backend = 'accelerometer';
    }
  }

  setCallback(cb: TiltCallback): void {
    this.callback = cb;
  }

  setPostureCallback(cb: PostureCallback): void {
    this.postureCallback = cb;
  }

  setSensitivity(level: number): void {
    switch (level) {
      case 0: this.threshold = THRESHOLD_LOW; break;
      case 1: this.threshold = THRESHOLD_MEDIUM; break;
      case 2: this.threshold = THRESHOLD_HIGH; break;
      default: this.threshold = THRESHOLD_MEDIUM;
    }
  }

  isAvailable(): boolean {
    return this.backend !== 'none';
  }

  async requestPermission(): Promise<boolean> {
    if (this.backend === 'devicemotion') {
      const DME = DeviceMotionEvent as unknown as {
        requestPermission?: () => Promise<string>;
      };
      if (typeof DME.requestPermission === 'function') {
        try {
          const result = await DME.requestPermission();
          this.permissionGranted = result === 'granted';
        } catch {
          this.permissionGranted = false;
        }
      } else {
        this.permissionGranted = true;
      }
    } else if (this.backend === 'accelerometer') {
      // Generic Sensor API uses Permissions API
      try {
        const result = await navigator.permissions.query({ name: 'accelerometer' as PermissionName });
        this.permissionGranted = result.state !== 'denied';
      } catch {
        // If permissions query fails, try anyway
        this.permissionGranted = true;
      }
    }
    return this.permissionGranted;
  }

  start(): void {
    if (this.listening || this.backend === 'none') return;

    if (this.backend === 'devicemotion') {
      window.addEventListener('devicemotion', this.handleMotion);
    } else if (this.backend === 'accelerometer') {
      this.startAccelerometer();
    }
    this.listening = true;
  }

  stop(): void {
    if (!this.listening) return;

    if (this.backend === 'devicemotion') {
      window.removeEventListener('devicemotion', this.handleMotion);
    } else if (this.accelerometer) {
      this.accelerometer.stop();
      this.accelerometer = null;
    }
    this.listening = false;
    this.gravity = null;
  }

  private startAccelerometer(): void {
    try {
      // Prefer GravitySensor (pre-filtered), fall back to Accelerometer
      const w = window as unknown as Record<string, unknown>;
      const SensorClass = w['GravitySensor'] ?? w['Accelerometer'];

      if (!SensorClass) return;

      const sensor = new (SensorClass as new (opts: { frequency: number }) => GenericSensor & AccelerometerReading)(
        { frequency: 60 }
      );

      sensor.addEventListener('reading', () => {
        if (sensor.x !== null && sensor.y !== null && sensor.z !== null) {
          this.processSample(sensor.x!, sensor.y!, sensor.z!);
        }
      });

      sensor.addEventListener('error', () => {
        this.backend = 'none';
      });

      sensor.start();
      this.accelerometer = sensor;
    } catch {
      this.backend = 'none';
    }
  }

  private processSample(x: number, y: number, z: number): void {
    const current: [number, number, number] = [x, y, z];
    this.sampleCount++;

    if (this.gravity === null) {
      this.gravity = [...current];
    } else {
      for (let i = 0; i < 3; i++) {
        this.gravity[i] = this.gravity[i] + ALPHA * (current[i] - this.gravity[i]);
      }
    }

    // Posture (debounced): flat when Z-axis gravity dominates; otherwise
    // decide between long edge (X dominates) and short edge (Y dominates).
    const absX = Math.abs(this.gravity[0]);
    const absY = Math.abs(this.gravity[1]);
    const absZ = Math.abs(this.gravity[2]);
    let detected: Posture;
    if (absZ > FLAT_Z_THRESHOLD) {
      detected = 'flat';
    } else if (this.currentPosture === 'edge') {
      detected = absY > absX * EDGE_HYSTERESIS ? 'portrait' : 'edge';
    } else {
      detected = absX >= absY ? 'edge' : 'portrait';
    }
    if (detected !== this.currentPosture) {
      if (this.pendingPosture !== detected) {
        this.pendingPosture = detected;
        clearTimeout(this.postureTimer);
        this.postureTimer = window.setTimeout(() => {
          this.currentPosture = detected;
          this.pendingPosture = null;
          this.postureCallback?.(detected, this.gravity![0]);
        }, 500);
      }
    } else {
      this.pendingPosture = null;
      clearTimeout(this.postureTimer);
    }

    const tilt = Math.atan2(-this.gravity[1], Math.abs(this.gravity[0]));
    const tiltDeg = Math.round((tilt * 180) / Math.PI);
    this.lastTiltDeg = tiltDeg;

    if (Math.abs(tiltDeg) >= this.threshold) {
      this.callback?.(tiltDeg);
    } else {
      this.callback?.(0);
    }
  }

  private handleMotion = (event: DeviceMotionEvent): void => {
    const ag = event.accelerationIncludingGravity;
    if (!ag || ag.x === null || ag.y === null || ag.z === null) return;
    this.processSample(ag.x, ag.y, ag.z);
  };
}
