# Smart Sign Language Glove

An ESP32 + MPU6050 glove that turns whole-hand movements into Arabic words, spoken aloud in the browser.

A single IMU on the back of the hand streams acceleration and angular rate at 50 Hz over USB. One HTML page reads it with the Web Serial API, recognises five built-in words with rule-based logic, and lets the user teach new words from 5 to 10 samples compared with Dynamic Time Warping. Recognised words appear on screen and are spoken with the Web Speech API.

## Built-in words

نعم (yes) · لا (no) · مرحبا (hello) · انتظر (wait) · من فضلك (please)

## Hardware

| Part | Role |
|---|---|
| ESP32 DevKit (ESP32-WROOM-32) | reads the sensor, calibrates, streams over USB |
| MPU6050 (GY-521) | 3-axis accelerometer + gyroscope on the back of the hand |
| Glove, wires, USB data cable | mounting and power |

Total indicative cost: 600 EGP.

## How it works

- **Firmware** (`firmware/sign_glove.ino`): non-blocking 50 Hz loop, one 14-byte I2C transaction per sample, gyroscope bias calibration saved in NVS, automatic I2C bus recovery (9 SCL pulses) after repeated read failures. Line format: `ms,ax,ay,az,gx,gy,gz`.
- **Orientation**: complementary filter (a = 0.98, dt = 20 ms) fusing gyroscope and accelerometer, with the accelerometer weight reduced under vibration and Roll reduced near Pitch = ±90°. Yaw is not used, because there is no magnetometer.
- **Rules**: words are detected by counting gyroscope direction reversals (threshold ±80 °/s) and by the gravity direction for static poses, with guards on dominant-axis energy share, rhythm regularity and parallel oscillation, plus a 1.5 s cooldown.
- **Learned words**: samples resampled to 32 frames x 6 features, DTW with a Sakoe-Chiba band of 6 frames normalised by path length, and a per-word threshold from leave-one-out distances.

## What was tested

- Firmware compiles with `--warnings all` on arduino-esp32 2.0.17 with zero warnings.
- Recognition logic on synthetic data: 150/150 intended movements recognised, 0 false words in 15 minutes of stillness, 43/45 taught-word cases correct.
- Interface: 22 automated Playwright checks passing in Chrome.

**Honest limitation:** those figures come from a simulator we wrote, and its movements are cleaner than human ones. They show the logic works as designed; they do not measure accuracy on real hands. A scripted trial of ten judged attempts per word on the physical glove has not been run yet, and the results table in the report is marked accordingly.

## What it does not do

It does not read finger shape, so it is a "words by movement" system for a small vocabulary, not a sign-language translator. Yaw drifts. It needs a USB cable and Chrome or Edge on a computer.

## Run it

1. Flash `firmware/sign_glove.ino` to the ESP32 (board: ESP32 Dev Module, core 2.0.17).
2. Open `dashboard/SignGlove_Dashboard.html` in Chrome or Edge.
3. Connect to the serial port, run the calibration wizard, and hold the glove still for 3 seconds.
4. Use simulation mode to try the interface without hardware.

## Team

Course project, Embedded Systems, Minia National University, December 2026. Team Fsociety, supervised by Dr. Inas Elgadawy and Eng. Salman Mohamed. Full report and presentation in `docs/`.
