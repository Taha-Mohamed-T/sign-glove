/*
 * Smart Sign Language Translator Glove - firmware v2.0
 * Board   : ESP32 Dev Module (arduino-esp32 core 2.0.17)
 * Sensor  : MPU6050 @ 0x68, SDA = GPIO21, SCL = GPIO22
 * Output  : USB serial, 115200 baud, 50 samples/s (same format as v1)
 *           CSV line: ms,ax,ay,az,gx,gy,gz   (accel in g, gyro in deg/s)
 *           Lines starting with '#' are status messages.
 * Commands (single character):
 *           c = calibrate gyro bias (keep the glove still for ~3 s)
 *           r = re-initialise the sensor and the I2C bus
 *           s = print status
 *           p = ping (replies "# pong")
 *           z = clear the saved calibration
 *
 * Sensor mounting: on the back of the hand, +X toward the fingers.
 * A single IMU measures hand motion and orientation only, not finger shape.
 */
#include <Arduino.h>
#include <Wire.h>
#include <Preferences.h>

static const uint8_t  PIN_SDA     = 21;
static const uint8_t  PIN_SCL     = 22;
static const uint8_t  MPU_ADDR    = 0x68;
static const uint32_t I2C_HZ      = 400000;
static const uint32_t SERIAL_BAUD = 115200;
static const uint32_t PERIOD_US   = 20000;   // 50 Hz

// MPU6050 registers
static const uint8_t REG_SMPLRT_DIV   = 0x19;
static const uint8_t REG_CONFIG       = 0x1A;
static const uint8_t REG_GYRO_CONFIG  = 0x1B;
static const uint8_t REG_ACCEL_CONFIG = 0x1C;
static const uint8_t REG_ACCEL_XOUT_H = 0x3B;
static const uint8_t REG_PWR_MGMT_1   = 0x6B;
static const uint8_t REG_WHO_AM_I     = 0x75;

// +-4 g  -> 8192 LSB/g ; +-1000 deg/s -> 32.8 LSB/(deg/s)  (same ranges as v1)
static const float ACCEL_LSB_PER_G   = 8192.0f;
static const float GYRO_LSB_PER_DPS  = 32.8f;

static Preferences prefs;
static float gyroBias[3] = {0.0f, 0.0f, 0.0f};
static bool  sensorOk    = false;
static uint8_t failCount = 0;
static uint32_t lastErrMs = 0;

static bool writeReg(uint8_t reg, uint8_t val) {
  Wire.beginTransmission(MPU_ADDR);
  Wire.write(reg);
  Wire.write(val);
  return Wire.endTransmission(true) == 0;
}

static bool readRegs(uint8_t reg, uint8_t *buf, uint8_t len) {
  Wire.beginTransmission(MPU_ADDR);
  Wire.write(reg);
  if (Wire.endTransmission(false) != 0) return false;
  const size_t got = Wire.requestFrom((uint16_t)MPU_ADDR, (size_t)len, true);   // native overload in core 2.0.17: no ambiguity
  if (got != len) return false;
  for (uint8_t i = 0; i < len; i++) {
    if (!Wire.available()) return false;
    buf[i] = (uint8_t)Wire.read();
  }
  return true;
}

// Frees a slave that holds SDA low (e.g. after a glitch or a bad joint), then restarts I2C.
static void i2cRecover() {
  Wire.end();
  pinMode(PIN_SDA, INPUT_PULLUP);
  pinMode(PIN_SCL, OUTPUT);
  for (uint8_t i = 0; i < 9; i++) {
    digitalWrite(PIN_SCL, LOW);  delayMicroseconds(5);
    digitalWrite(PIN_SCL, HIGH); delayMicroseconds(5);
  }
  pinMode(PIN_SCL, INPUT_PULLUP);
  Wire.begin((int)PIN_SDA, (int)PIN_SCL, I2C_HZ);
  Wire.setTimeOut(50);
}

static bool initSensor() {
  uint8_t who = 0;
  if (!readRegs(REG_WHO_AM_I, &who, 1)) {
    Serial.println("# error mpu_not_found (check SDA=GPIO21, SCL=GPIO22, 3.3V, GND and solder joints)");
    return false;
  }
  if (!writeReg(REG_PWR_MGMT_1, 0x80)) return false;   // device reset
  delay(100);
  if (!writeReg(REG_PWR_MGMT_1, 0x01)) return false;   // wake up, PLL with X gyro
  delay(10);
  bool ok = true;
  ok &= writeReg(REG_SMPLRT_DIV, 19);                  // 1 kHz / (1+19) = 50 Hz
  ok &= writeReg(REG_CONFIG, 0x03);                    // digital low-pass ~44 Hz
  ok &= writeReg(REG_GYRO_CONFIG, 0x10);               // +-1000 deg/s
  ok &= writeReg(REG_ACCEL_CONFIG, 0x08);              // +-4 g
  if (!ok) {
    Serial.println("# error mpu_config_failed");
    return false;
  }
  Serial.print("# mpu ok who=0x");
  Serial.println(who, HEX);
  return true;
}

static bool readSample(float &ax, float &ay, float &az, float &gx, float &gy, float &gz) {
  uint8_t b[14];
  if (!readRegs(REG_ACCEL_XOUT_H, b, 14)) return false;
  const int16_t rax = (int16_t)((b[0] << 8) | b[1]);
  const int16_t ray = (int16_t)((b[2] << 8) | b[3]);
  const int16_t raz = (int16_t)((b[4] << 8) | b[5]);
  const int16_t rgx = (int16_t)((b[8] << 8) | b[9]);
  const int16_t rgy = (int16_t)((b[10] << 8) | b[11]);
  const int16_t rgz = (int16_t)((b[12] << 8) | b[13]);
  ax = rax / ACCEL_LSB_PER_G;
  ay = ray / ACCEL_LSB_PER_G;
  az = raz / ACCEL_LSB_PER_G;
  gx = rgx / GYRO_LSB_PER_DPS - gyroBias[0];
  gy = rgy / GYRO_LSB_PER_DPS - gyroBias[1];
  gz = rgz / GYRO_LSB_PER_DPS - gyroBias[2];
  return true;
}

static void loadCalibration() {
  prefs.begin("glove", true);
  gyroBias[0] = prefs.getFloat("gbx", 0.0f);
  gyroBias[1] = prefs.getFloat("gby", 0.0f);
  gyroBias[2] = prefs.getFloat("gbz", 0.0f);
  prefs.end();
}

static void saveCalibration() {
  prefs.begin("glove", false);
  prefs.putFloat("gbx", gyroBias[0]);
  prefs.putFloat("gby", gyroBias[1]);
  prefs.putFloat("gbz", gyroBias[2]);
  prefs.end();
}

static void calibrate() {
  if (!sensorOk) {
    Serial.println("# cal fail sensor_not_ready");
    Serial.println("# ready");
    return;
  }
  Serial.println("# calibrating");
  const float oldBias[3] = {gyroBias[0], gyroBias[1], gyroBias[2]};
  gyroBias[0] = gyroBias[1] = gyroBias[2] = 0.0f;
  const uint16_t N = 150;
  double sum[3] = {0, 0, 0};
  double sq[3]  = {0, 0, 0};
  uint16_t n = 0;
  uint32_t next = micros();
  while (n < N) {
    if ((int32_t)(micros() - next) >= 0) {
      next += PERIOD_US;
      float ax, ay, az, gx, gy, gz;
      if (readSample(ax, ay, az, gx, gy, gz)) {
        const float g[3] = {gx, gy, gz};
        for (uint8_t i = 0; i < 3; i++) {
          sum[i] += g[i];
          sq[i]  += (double)g[i] * g[i];
        }
        n++;
      } else {
        gyroBias[0] = oldBias[0]; gyroBias[1] = oldBias[1]; gyroBias[2] = oldBias[2];
        Serial.println("# cal fail i2c_read");
        Serial.println("# ready");
        return;
      }
    }
  }
  float mean[3], sd[3];
  bool still = true;
  for (uint8_t i = 0; i < 3; i++) {
    mean[i] = (float)(sum[i] / n);
    const double var = sq[i] / n - (double)mean[i] * mean[i];
    sd[i] = (float)sqrt(var > 0.0 ? var : 0.0);
    if (sd[i] > 3.0f || fabsf(mean[i]) > 40.0f) still = false;
  }
  if (!still) {
    gyroBias[0] = oldBias[0]; gyroBias[1] = oldBias[1]; gyroBias[2] = oldBias[2];
    Serial.println("# cal fail moving (hold the glove still and send c again)");
    Serial.println("# ready");
    return;
  }
  gyroBias[0] = mean[0]; gyroBias[1] = mean[1]; gyroBias[2] = mean[2];
  saveCalibration();
  char msg[96];
  snprintf(msg, sizeof(msg), "# cal ok gx=%.3f gy=%.3f gz=%.3f noise=%.3f", mean[0], mean[1], mean[2], (sd[0] + sd[1] + sd[2]) / 3.0f);
  Serial.println(msg);
  Serial.println("# ready");
}

static void printStatus() {
  char msg[128];
  snprintf(msg, sizeof(msg), "# status sensor=%s bias=%.3f,%.3f,%.3f uptime_ms=%lu",
           sensorOk ? "ok" : "missing", gyroBias[0], gyroBias[1], gyroBias[2], (unsigned long)millis());
  Serial.println(msg);
}

static void handleCommands() {
  while (Serial.available() > 0) {
    const int c = Serial.read();
    switch (c) {
      case 'c': case 'C': calibrate(); break;
      case 'r': case 'R':
        i2cRecover();
        sensorOk = initSensor();
        failCount = 0;
        break;
      case 's': case 'S': printStatus(); break;
      case 'p': case 'P': Serial.println("# pong"); break;
      case 'z': case 'Z':
        gyroBias[0] = gyroBias[1] = gyroBias[2] = 0.0f;
        saveCalibration();
        Serial.println("# cal cleared");
        break;
      default: break;
    }
  }
}

void setup() {
  Serial.begin(SERIAL_BAUD);
  delay(300);
  Serial.println("# glove firmware v2.0 csv=ms,ax,ay,az,gx,gy,gz rate=50Hz");
  loadCalibration();
  Wire.begin((int)PIN_SDA, (int)PIN_SCL, I2C_HZ);
  Wire.setTimeOut(50);
  sensorOk = initSensor();
  if (sensorOk) calibrate();   // like v1: calibrate at start-up (keeps the saved bias if the glove moves)
  else Serial.println("# ready");
}

void loop() {
  static uint32_t nextTick = micros();
  handleCommands();

  const uint32_t now = micros();
  if ((int32_t)(now - nextTick) < 0) return;
  nextTick += PERIOD_US;
  if ((int32_t)(now - nextTick) > (int32_t)(5 * PERIOD_US)) nextTick = now + PERIOD_US;  // resync after a long stall

  if (!sensorOk) {
    // retry about once per second
    if (millis() - lastErrMs > 1000) {
      lastErrMs = millis();
      i2cRecover();
      sensorOk = initSensor();
    }
    return;
  }

  float ax, ay, az, gx, gy, gz;
  if (readSample(ax, ay, az, gx, gy, gz)) {
    failCount = 0;
    char line[96];
    snprintf(line, sizeof(line), "%lu,%.3f,%.3f,%.3f,%.1f,%.1f,%.1f",
             (unsigned long)millis(), ax, ay, az, gx, gy, gz);
    Serial.println(line);
  } else if (++failCount >= 5) {
    Serial.println("# i2c error (trying to recover the bus)");
    i2cRecover();
    sensorOk = initSensor();
    failCount = 0;
    lastErrMs = millis();
    if (sensorOk) Serial.println("# i2c recovered");
  }
}
