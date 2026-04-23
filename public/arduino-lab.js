const DIGITAL_PINS = ["D2", "D3", "D4", "D5", "D6", "D7", "D8", "D9", "D10", "D11", "D12", "D13"];
const PWM_PINS = ["D3", "D5", "D6", "D9", "D10", "D11"];
const ANALOG_PINS = ["A0", "A1", "A2", "A3", "A4", "A5"];
const SERVO_PIN_OPTIONS = [
  ...DIGITAL_PINS.map((pin) => [pin, pin]),
  ...ANALOG_PINS.map((pin) => [pin, pin]),
  ["D20", "D20"],
  ["D21", "D21"],
];
const SERVO_PINS = SERVO_PIN_OPTIONS.map(([value]) => value);
const DC_MOTORS = [
  ["1", "DC모터 1 (D5, D6)"],
  ["2", "DC모터 2 (D12, D13)"],
  ["3", "DC모터 3 (D8, D9)"],
  ["4", "DC모터 4 (D10, D11)"],
];
const MOTOR_DIRECTIONS = [
  ["FORWARD", "정방향"],
  ["BACKWARD", "역방향"],
  ["STOP", "정지"],
];
const WORKSPACE_STORAGE_KEY = "aimakeware-arduino-workspace";

const connectBtn = document.getElementById("connectBtn");
const disconnectBtn = document.getElementById("disconnectBtn");
const serialChip = document.getElementById("serialChip");
const portInfo = document.getElementById("portInfo");
const modeInfo = document.getElementById("modeInfo");
const firmwareInfo = document.getElementById("firmwareInfo");
const lastResponse = document.getElementById("lastResponse");
const runState = document.getElementById("runState");
const generatedCode = document.getElementById("generatedCode");
const logView = document.getElementById("logView");
const workspaceFileInput = document.getElementById("workspaceFileInput");
const monitorList = document.getElementById("monitorList");
const monitorType = document.getElementById("monitorType");
const monitorPin = document.getElementById("monitorPin");
const firmwareProject = document.getElementById("firmwareProject");
const firmwarePort = document.getElementById("firmwarePort");
const firmwareFqbn = document.getElementById("firmwareFqbn");
const firmwareJobState = document.getElementById("firmwareJobState");

let port = null;
let reader = null;
let writer = null;
let readableClosed = null;
let readLoopActive = false;
let lineBuffer = "";
let lineBacklog = [];
let lineWaiters = [];
let commandChain = Promise.resolve();
let isProgramRunning = false;
let stopRequested = false;
let monitorTimer = null;
let monitors = [];
let firmwareProjects = [];
let firmwareBusy = false;

const jsGenerator = (window.javascript && window.javascript.javascriptGenerator) || Blockly.JavaScript;

function fillSelect(select, values) {
  select.innerHTML = values.map((value) => `<option value="${value}">${value}</option>`).join("");
}

function fillOptionSelect(select, options) {
  select.innerHTML = options.map(([value, label]) => `<option value="${value}">${label}</option>`).join("");
}

function appendLog(message) {
  const time = new Date().toLocaleTimeString();
  logView.textContent += `[${time}] ${message}\n`;
  logView.scrollTop = logView.scrollHeight;
}

function setConnectionState(connected, detail = "") {
  serialChip.textContent = connected ? "UNO 연결됨" : "연결 안 됨";
  serialChip.classList.toggle("offline", !connected);
  portInfo.textContent = detail || (connected ? "권한 있음" : "선택 전");
  connectBtn.disabled = connected;
  disconnectBtn.disabled = !connected;
}

function setRunState(text) {
  runState.textContent = text;
}

function setFirmwareState(text) {
  firmwareJobState.textContent = text;
}

function setModeInfo(mode, detail = "") {
  modeInfo.textContent = detail ? `${mode} - ${detail}` : mode;
}

function setFirmwareBusyState(busy) {
  firmwareBusy = busy;
  document.getElementById("compileFirmwareBtn").disabled = busy;
  document.getElementById("uploadFirmwareBtn").disabled = busy;
  document.getElementById("recoverFirmwareBtn").disabled = busy;
  document.getElementById("refreshPortsBtn").disabled = busy;
}

function setProgramButtons(running) {
  document.getElementById("runBtn").disabled = running;
  document.getElementById("stopBtn").disabled = !running;
}

function getSelectedProject() {
  return firmwareProjects.find((project) => project.id === firmwareProject.value) || null;
}

function syncSelectedProjectInfo() {
  const project = getSelectedProject();
  firmwareFqbn.textContent = project ? project.fqbn : "선택 전";
}

function parsePortInfo(serialPort) {
  if (!serialPort || typeof serialPort.getInfo !== "function") {
    return "알 수 없음";
  }
  const info = serialPort.getInfo();
  const vendor = info.usbVendorId ? `VID ${info.usbVendorId.toString(16)}` : "VID ?";
  const product = info.usbProductId ? `PID ${info.usbProductId.toString(16)}` : "PID ?";
  return `${vendor} / ${product}`;
}

function resolveWaitingLine(line) {
  for (let i = 0; i < lineWaiters.length; i += 1) {
    const waiter = lineWaiters[i];
    if (!waiter.filter || waiter.filter(line)) {
      lineWaiters.splice(i, 1);
      waiter.resolve(line);
      return true;
    }
  }
  return false;
}

function handleIncomingLine(line) {
  if (!line) {
    return;
  }
  appendLog(`< ${line}`);
  if (!resolveWaitingLine(line)) {
    lineBacklog.push(line);
  }
}

async function startReadLoop() {
  while (port && port.readable && readLoopActive) {
    try {
      const { value, done } = await reader.read();
      if (done) {
        break;
      }
      lineBuffer += value;
      const lines = lineBuffer.split(/\r?\n/);
      lineBuffer = lines.pop();
      lines.forEach(handleIncomingLine);
    } catch (error) {
      appendLog(`! read error: ${error.message}`);
      break;
    }
  }
}

function waitForLine(filter, timeoutMs = 2500) {
  for (let i = 0; i < lineBacklog.length; i += 1) {
    const line = lineBacklog[i];
    if (!filter || filter(line)) {
      lineBacklog.splice(i, 1);
      return Promise.resolve(line);
    }
  }

  return new Promise((resolve, reject) => {
    const waiter = {
      filter,
      resolve: (line) => {
        clearTimeout(timeoutId);
        resolve(line);
      },
    };
    const timeoutId = setTimeout(() => {
      const index = lineWaiters.indexOf(waiter);
      if (index >= 0) {
        lineWaiters.splice(index, 1);
      }
      reject(new Error("응답 시간 초과"));
    }, timeoutMs);
    lineWaiters.push(waiter);
  });
}

async function writeLine(line) {
  if (!writer) {
    throw new Error("시리얼 포트가 연결되지 않았습니다.");
  }
  appendLog(`> ${line}`);
  await writer.write(new TextEncoder().encode(`${line}\n`));
}

function parseReply(line) {
  lastResponse.textContent = line;
  if (line.startsWith("ERR ")) {
    throw new Error(line.slice(4));
  }
  if (!line.startsWith("OK ")) {
    return { raw: line };
  }
  return { raw: line, parts: line.split(" ") };
}

function enqueueCommand(task) {
  commandChain = commandChain.then(task, task);
  return commandChain;
}

async function command(line, matcher) {
  return enqueueCommand(async () => {
    await writeLine(line);
    const responseLine = await waitForLine((raw) => raw.startsWith("OK ") || raw.startsWith("ERR "));
    const response = parseReply(responseLine);
    if (matcher) {
      matcher(response);
    }
    return response;
  });
}

async function fetchJson(url, options = {}) {
  const response = await fetch(url, options);
  const data = await response.json().catch(() => ({}));
  if (!response.ok) {
    throw new Error(data.error || `HTTP ${response.status}`);
  }
  return data;
}

async function loadFirmwareProjects() {
  const data = await fetchJson("/api/firmware/projects");
  firmwareProjects = data.projects || [];
  firmwareProject.innerHTML = firmwareProjects.map((project) => `<option value="${project.id}">${project.label}</option>`).join("");
  syncSelectedProjectInfo();
}

async function loadFirmwarePorts() {
  const data = await fetchJson("/api/firmware/ports");
  const ports = data.ports || [];
  if (ports.length === 0) {
    firmwarePort.innerHTML = `<option value="">연결된 포트 없음</option>`;
    return;
  }

  firmwarePort.innerHTML = ports.map((item) => {
    const meta = [item.protocolLabel, item.vid, item.pid].filter(Boolean).join(" / ");
    const label = meta ? `${item.address} - ${meta}` : item.address;
    return `<option value="${item.address}">${label}</option>`;
  }).join("");
}

async function runFirmwareAction(action) {
  const project = getSelectedProject();
  if (!project) {
    throw new Error("펌웨어 프로젝트를 선택하세요.");
  }

  updateGeneratedCode();

  const payload = {
    projectId: project.id,
    sourceCode: project.id === "uno-blockly-web-ui" ? generatedCode.value : "",
  };
  if (action !== "compile") {
    if (!firmwarePort.value) {
      throw new Error("업로드 포트를 선택하세요.");
    }
    payload.port = firmwarePort.value;
  }

  setFirmwareBusyState(true);
  setFirmwareState(
    action === "compile" ? "컴파일 중" : action === "upload" ? "업로드 중" : "복구 중"
  );
  appendLog(`firmware ${action}: ${project.label}`);

  try {
    const data = await fetchJson(`/api/firmware/${action}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload),
    });
    if (data.output) {
      appendLog(data.output);
    }
    if (data.sketchPath) {
      appendLog(`sketch path: ${data.sketchPath}`);
    }
    setFirmwareState(
      action === "compile" ? "컴파일 완료" : action === "upload" ? "업로드 완료" : "복구 완료"
    );
    if (action === "upload") {
      setModeInfo("업로드 모드", "보드 단독 실행");
    } else if (action === "recover") {
      setModeInfo("실시간 모드", "COM 연결 대기");
    }
  } catch (error) {
    setFirmwareState("오류");
    appendLog(`! firmware ${action} failed: ${error.message}`);
    throw error;
  } finally {
    setFirmwareBusyState(false);
  }
}

async function connectSerial() {
  if (!("serial" in navigator)) {
    throw new Error("Chrome 또는 Edge에서 Web Serial API를 사용해야 합니다.");
  }

  port = await navigator.serial.requestPort();
  await port.open({ baudRate: 115200 });

  const textDecoder = new TextDecoderStream();
  readableClosed = port.readable.pipeTo(textDecoder.writable);
  reader = textDecoder.readable.getReader();
  writer = port.writable.getWriter();
  readLoopActive = true;
  startReadLoop();

  setConnectionState(true, parsePortInfo(port));
  setRunState("연결 중");
  appendLog("UNO reset wait...");

  const readyLine = await waitForLine((line) => line.startsWith("READY "), 4000);
  firmwareInfo.textContent = readyLine.replace("READY ", "");
  setModeInfo("실시간 모드", "Web Serial 연결됨");

  await command("PING", (response) => {
    if (response.raw !== "OK PONG") {
      throw new Error(`예상하지 못한 응답: ${response.raw}`);
    }
  });

  setRunState("대기");
  startMonitorLoop();
}

async function disconnectSerial() {
  stopRequested = true;
  isProgramRunning = false;
  stopMonitorLoop();
  lineWaiters.forEach((waiter) => waiter.resolve("ERR DISCONNECTED"));
  lineWaiters = [];
  lineBacklog = [];

  if (reader) {
    try {
      await reader.cancel();
    } catch (error) {
      // Ignore close errors.
    }
    reader.releaseLock();
    reader = null;
  }

  if (writer) {
    writer.releaseLock();
    writer = null;
  }

  if (port) {
    try {
      await readableClosed;
    } catch (error) {
      // Ignore close errors.
    }
    try {
      await port.close();
    } catch (error) {
      // Ignore close errors.
    }
  }

  port = null;
  readLoopActive = false;
  firmwareInfo.textContent = "확인 전";
  setModeInfo("확인 전");
  lastResponse.textContent = "없음";
  setConnectionState(false);
  setRunState("대기");
}

const arduino = {
  async ensureConnected() {
    if (!port || !writer) {
      throw new Error("먼저 COM 포트를 연결하세요.");
    }
  },
  async pinMode(pin, mode) {
    await this.ensureConnected();
    await command(`PINMODE ${pin} ${mode}`);
  },
  async digitalWrite(pin, value) {
    await this.ensureConnected();
    await command(`DWRITE ${pin} ${value ? 1 : 0}`);
  },
  async digitalRead(pin) {
    await this.ensureConnected();
    const response = await command(`DREAD ${pin}`);
    return Number(response.parts[3]);
  },
  async analogRead(pin) {
    await this.ensureConnected();
    const response = await command(`AREAD ${pin}`);
    return Number(response.parts[3]);
  },
  async pwmWrite(pin, value) {
    await this.ensureConnected();
    const clipped = Math.max(0, Math.min(255, Number(value)));
    await command(`AWRITE ${pin} ${Math.round(clipped)}`);
  },
  async servoWrite(pin, angle) {
    await this.ensureConnected();
    const clipped = Math.max(0, Math.min(180, Number(angle)));
    await command(`SWRITE ${pin} ${Math.round(clipped)}`);
  },
  async motorWrite(motorId, direction, speed = 255) {
    await this.ensureConnected();
    const clipped = direction === "STOP" ? 0 : Math.max(0, Math.min(255, Number(speed)));
    await command(`MOTOR ${motorId} ${direction} ${Math.round(clipped)}`);
  },
  async delay(ms) {
    const endTime = Date.now() + Math.max(0, Number(ms));
    while (Date.now() < endTime) {
      await this.stopPoint();
      await new Promise((resolve) => setTimeout(resolve, Math.min(50, endTime - Date.now())));
    }
  },
  async stopPoint() {
    if (stopRequested) {
      throw new Error("사용자가 실행을 중지했습니다.");
    }
  },
};

Blockly.defineBlocksWithJsonArray([
  { type: "arduino_pin_mode", message0: "핀 %1 모드 %2", args0: [{ type: "field_dropdown", name: "PIN", options: DIGITAL_PINS.map((pin) => [pin, pin]) }, { type: "field_dropdown", name: "MODE", options: [["OUTPUT", "OUTPUT"], ["INPUT", "INPUT"], ["INPUT_PULLUP", "INPUT_PULLUP"]] }], previousStatement: null, nextStatement: null, colour: 25 },
  { type: "arduino_digital_write", message0: "디지털 쓰기 %1 값 %2", args0: [{ type: "field_dropdown", name: "PIN", options: DIGITAL_PINS.map((pin) => [pin, pin]) }, { type: "field_dropdown", name: "VALUE", options: [["HIGH", "1"], ["LOW", "0"]] }], previousStatement: null, nextStatement: null, colour: 25 },
  { type: "arduino_pwm_write", message0: "PWM 쓰기 %1 값 %2", args0: [{ type: "field_dropdown", name: "PIN", options: PWM_PINS.map((pin) => [pin, pin]) }, { type: "input_value", name: "VALUE", check: "Number" }], previousStatement: null, nextStatement: null, colour: 25 },
  { type: "arduino_servo_write", message0: "서보 쓰기 %1 각도 %2", args0: [{ type: "field_dropdown", name: "PIN", options: SERVO_PIN_OPTIONS.map(([value, label]) => [label, value]) }, { type: "input_value", name: "ANGLE", check: "Number" }], previousStatement: null, nextStatement: null, colour: 25 },
  { type: "arduino_dc_motor", message0: "%1 %2 속도 %3", args0: [{ type: "field_dropdown", name: "MOTOR", options: DC_MOTORS.map(([value, label]) => [label, value]) }, { type: "field_dropdown", name: "DIRECTION", options: MOTOR_DIRECTIONS.map(([value, label]) => [label, value]) }, { type: "input_value", name: "SPEED", check: "Number" }], previousStatement: null, nextStatement: null, colour: 15 },
  { type: "arduino_wait_ms", message0: "%1 ms 기다리기", args0: [{ type: "input_value", name: "TIME", check: "Number" }], previousStatement: null, nextStatement: null, colour: 25 },
  { type: "arduino_digital_read", message0: "디지털 읽기 %1", args0: [{ type: "field_dropdown", name: "PIN", options: DIGITAL_PINS.map((pin) => [pin, pin]) }], output: "Number", colour: 156 },
  { type: "arduino_analog_read", message0: "아날로그 읽기 %1", args0: [{ type: "field_dropdown", name: "PIN", options: ANALOG_PINS.map((pin) => [pin, pin]) }], output: "Number", colour: 156 },
]);

jsGenerator.forBlock.arduino_pin_mode = function(block) {
  return `await arduino.stopPoint();\nawait arduino.pinMode("${block.getFieldValue("PIN")}", "${block.getFieldValue("MODE")}");\n`;
};
jsGenerator.forBlock.arduino_digital_write = function(block) {
  return `await arduino.stopPoint();\nawait arduino.digitalWrite("${block.getFieldValue("PIN")}", ${block.getFieldValue("VALUE")});\n`;
};
jsGenerator.forBlock.arduino_pwm_write = function(block, generator) {
  const value = generator.valueToCode(block, "VALUE", jsGenerator.ORDER_NONE) || "0";
  return `await arduino.stopPoint();\nawait arduino.pwmWrite("${block.getFieldValue("PIN")}", ${value});\n`;
};
jsGenerator.forBlock.arduino_servo_write = function(block, generator) {
  const angle = generator.valueToCode(block, "ANGLE", jsGenerator.ORDER_NONE) || "90";
  return `await arduino.stopPoint();\nawait arduino.servoWrite("${block.getFieldValue("PIN")}", ${angle});\n`;
};
jsGenerator.forBlock.arduino_dc_motor = function(block, generator) {
  const speed = generator.valueToCode(block, "SPEED", jsGenerator.ORDER_NONE) || "255";
  return `await arduino.stopPoint();\nawait arduino.motorWrite("${block.getFieldValue("MOTOR")}", "${block.getFieldValue("DIRECTION")}", ${speed});\n`;
};
jsGenerator.forBlock.arduino_wait_ms = function(block, generator) {
  const time = generator.valueToCode(block, "TIME", jsGenerator.ORDER_NONE) || "0";
  return `await arduino.stopPoint();\nawait arduino.delay(${time});\n`;
};
jsGenerator.forBlock.arduino_digital_read = function(block) {
  return [`await arduino.digitalRead("${block.getFieldValue("PIN")}")`, jsGenerator.ORDER_NONE];
};
jsGenerator.forBlock.arduino_analog_read = function(block) {
  return [`await arduino.analogRead("${block.getFieldValue("PIN")}")`, jsGenerator.ORDER_NONE];
};

const ARDUINO_MOTOR_PINS = {
  1: [5, 6],
  2: [12, 13],
  3: [8, 9],
  4: [10, 11],
};
const ARDUINO_PWM_PINS = new Set([3, 5, 6, 9, 10, 11]);
const ARDUINO_COMPARE_OPERATORS = {
  EQ: "==",
  NEQ: "!=",
  LT: "<",
  LTE: "<=",
  GT: ">",
  GTE: ">=",
};
const ARDUINO_MATH_OPERATORS = {
  ADD: "+",
  MINUS: "-",
  MULTIPLY: "*",
  DIVIDE: "/",
};

function pinToArduino(pin) {
  return pin.startsWith("D") ? pin.slice(1) : pin;
}

function indentArduino(code, level = 1) {
  const pad = "  ".repeat(level);
  return code
    .split("\n")
    .filter((line) => line.length > 0)
    .map((line) => `${pad}${line}`)
    .join("\n");
}

function makeArduinoContext() {
  const variables = new Map();
  workspace.getAllVariables().forEach((variable, index) => {
    variables.set(variable.getId(), `var_${index + 1}`);
  });
  return { variables, loopIndex: 0, unsupported: new Set() };
}

function variableNameForBlock(block, context) {
  const variable = block.getField("VAR")?.getVariable();
  if (!variable) {
    return "var_0";
  }
  if (!context.variables.has(variable.getId())) {
    context.variables.set(variable.getId(), `var_${context.variables.size + 1}`);
  }
  return context.variables.get(variable.getId());
}

function valueToArduino(block, inputName, context, fallback = "0") {
  const child = block.getInputTargetBlock(inputName);
  return child ? expressionBlockToArduino(child, context) : fallback;
}

function statementToArduino(block, inputName, context) {
  const child = block.getInputTargetBlock(inputName);
  return child ? statementStackToArduino(child, context) : "";
}

function expressionBlockToArduino(block, context) {
  if (!block || block.disabled) {
    return "0";
  }

  switch (block.type) {
    case "math_number":
      return String(Number(block.getFieldValue("NUM") || 0));
    case "math_arithmetic": {
      const op = block.getFieldValue("OP");
      const left = valueToArduino(block, "A", context);
      const right = valueToArduino(block, "B", context);
      if (op === "POWER") {
        return `pow(${left}, ${right})`;
      }
      return `(${left} ${ARDUINO_MATH_OPERATORS[op] || "+"} ${right})`;
    }
    case "math_modulo":
      return `(${valueToArduino(block, "DIVIDEND", context)} % ${valueToArduino(block, "DIVISOR", context, "1")})`;
    case "math_random_int":
      return `random(${valueToArduino(block, "FROM", context)}, ${valueToArduino(block, "TO", context)} + 1)`;
    case "logic_boolean":
      return block.getFieldValue("BOOL") === "TRUE" ? "true" : "false";
    case "logic_compare":
      return `(${valueToArduino(block, "A", context)} ${ARDUINO_COMPARE_OPERATORS[block.getFieldValue("OP")] || "=="} ${valueToArduino(block, "B", context)})`;
    case "logic_operation":
      return `(${valueToArduino(block, "A", context, "false")} ${block.getFieldValue("OP") === "AND" ? "&&" : "||"} ${valueToArduino(block, "B", context, "false")})`;
    case "variables_get":
      return variableNameForBlock(block, context);
    case "arduino_digital_read":
      return `digitalRead(${pinToArduino(block.getFieldValue("PIN"))})`;
    case "arduino_analog_read":
      return `analogRead(${pinToArduino(block.getFieldValue("PIN"))})`;
    default:
      context.unsupported.add(block.type);
      return "0";
  }
}

function motorStatementToArduino(block, context) {
  const motorId = block.getFieldValue("MOTOR");
  const direction = block.getFieldValue("DIRECTION");
  const speed = direction === "STOP" ? "0" : valueToArduino(block, "SPEED", context, "255");
  return `motorWrite(${motorId}, ${direction}, ${speed});`;
}

function statementBlockToArduino(block, context) {
  if (!block || block.disabled) {
    return "";
  }

  switch (block.type) {
    case "arduino_pin_mode":
      return `pinMode(${pinToArduino(block.getFieldValue("PIN"))}, ${block.getFieldValue("MODE")});`;
    case "arduino_digital_write":
      return `digitalWrite(${pinToArduino(block.getFieldValue("PIN"))}, ${block.getFieldValue("VALUE") === "1" ? "HIGH" : "LOW"});`;
    case "arduino_pwm_write":
      return `analogWrite(${pinToArduino(block.getFieldValue("PIN"))}, constrain(${valueToArduino(block, "VALUE", context)}, 0, 255));`;
    case "arduino_servo_write":
      return `servoWrite(${pinToArduino(block.getFieldValue("PIN"))}, ${valueToArduino(block, "ANGLE", context, "90")});`;
    case "arduino_dc_motor":
      return motorStatementToArduino(block, context);
    case "arduino_wait_ms":
      return `delay(${valueToArduino(block, "TIME", context)});`;
    case "variables_set":
      return `${variableNameForBlock(block, context)} = ${valueToArduino(block, "VALUE", context)};`;
    case "controls_repeat_ext": {
      const loopVar = `i_${context.loopIndex++}`;
      const body = statementToArduino(block, "DO", context);
      return [
        `for (long ${loopVar} = 0; ${loopVar} < ${valueToArduino(block, "TIMES", context)}; ${loopVar}++) {`,
        body ? indentArduino(body) : "  ",
        "}",
      ].join("\n");
    }
    case "controls_if": {
      const lines = [];
      let index = 0;
      while (block.getInput(`IF${index}`)) {
        const condition = valueToArduino(block, `IF${index}`, context, "false");
        const body = statementToArduino(block, `DO${index}`, context);
        lines.push(`${index === 0 ? "if" : "else if"} (${condition}) {`);
        lines.push(body ? indentArduino(body) : "  ");
        lines.push("}");
        index += 1;
      }
      if (block.getInput("ELSE")) {
        const elseBody = statementToArduino(block, "ELSE", context);
        lines.push("else {");
        lines.push(elseBody ? indentArduino(elseBody) : "  ");
        lines.push("}");
      }
      return lines.join("\n");
    }
    default:
      context.unsupported.add(block.type);
      return `// Unsupported block: ${block.type}`;
  }
}

function statementStackToArduino(firstBlock, context) {
  const lines = [];
  let block = firstBlock;
  while (block) {
    const code = statementBlockToArduino(block, context);
    if (code) {
      lines.push(code);
    }
    block = block.getNextBlock();
  }
  return lines.join("\n");
}

function workspaceToArduinoSource() {
  const context = makeArduinoContext();
  const topBlocks = workspace.getTopBlocks(true).filter((block) => !block.outputConnection);
  const body = topBlocks.map((block) => statementStackToArduino(block, context)).filter(Boolean).join("\n");
  const variableDeclarations = Array.from(context.variables.values()).map((name) => `long ${name} = 0;`).join("\n");
  const motorPins = Object.entries(ARDUINO_MOTOR_PINS)
    .map(([id, pins]) => `const uint8_t MOTOR_${id}_PINS[2] = {${pins[0]}, ${pins[1]}};`)
    .join("\n");
  const unsupportedWarning = context.unsupported.size > 0
    ? `// WARNING: unsupported blocks were found: ${Array.from(context.unsupported).sort().join(", ")}\n// Unsupported blocks may compile incorrectly or be replaced with placeholder code.\n\n`
    : "";

  return `${unsupportedWarning}#include <Arduino.h>
#include <Servo.h>

${motorPins}
constexpr uint8_t SERVO_PIN_LIMIT = 21;
constexpr uint8_t MAX_ACTIVE_SERVOS = 12;
Servo servos[MAX_ACTIVE_SERVOS];
int8_t servoSlotForPin[SERVO_PIN_LIMIT + 1];
uint8_t servoCount = 0;
${variableDeclarations ? `\n${variableDeclarations}\n` : ""}
enum MotorDirection {
  STOP = 0,
  FORWARD = 1,
  BACKWARD = 2
};

bool isPwmPin(uint8_t pin) {
  return pin == 3 || pin == 5 || pin == 6 || pin == 9 || pin == 10 || pin == 11;
}

void writeMotorPin(uint8_t pin, int speed) {
  pinMode(pin, OUTPUT);
  speed = constrain(speed, 0, 255);
  if (isPwmPin(pin)) {
    analogWrite(pin, speed);
  } else {
    digitalWrite(pin, speed == 0 ? LOW : HIGH);
  }
}

void motorWrite(uint8_t motor, int direction, int speed) {
  const uint8_t* pins = nullptr;
  if (motor == 1) pins = MOTOR_1_PINS;
  if (motor == 2) pins = MOTOR_2_PINS;
  if (motor == 3) pins = MOTOR_3_PINS;
  if (motor == 4) pins = MOTOR_4_PINS;
  if (!pins) return;

  if (direction == FORWARD) {
    writeMotorPin(pins[0], speed);
    writeMotorPin(pins[1], 0);
  } else if (direction == BACKWARD) {
    writeMotorPin(pins[0], 0);
    writeMotorPin(pins[1], speed);
  } else {
    writeMotorPin(pins[0], 0);
    writeMotorPin(pins[1], 0);
  }
}

int8_t getServoSlot(uint8_t pin) {
  if (pin > 21) {
    return -1;
  }
  if (servoSlotForPin[pin] >= 0) {
    return servoSlotForPin[pin];
  }
  if (servoCount >= MAX_ACTIVE_SERVOS) {
    return -1;
  }
  const uint8_t slot = servoCount++;
  servos[slot].attach(pin);
  servoSlotForPin[pin] = static_cast<int8_t>(slot);
  return static_cast<int8_t>(slot);
}

void servoWrite(uint8_t pin, int angle) {
  angle = constrain(angle, 0, 180);
  const int8_t slot = getServoSlot(pin);
  if (slot < 0) {
    return;
  }
  servos[slot].write(angle);
}

void setup() {
  randomSeed(analogRead(A0));
  for (uint8_t i = 0; i <= SERVO_PIN_LIMIT; i++) {
    servoSlotForPin[i] = -1;
  }
  writeMotorPin(MOTOR_1_PINS[0], 0);
  writeMotorPin(MOTOR_1_PINS[1], 0);
  writeMotorPin(MOTOR_2_PINS[0], 0);
  writeMotorPin(MOTOR_2_PINS[1], 0);
  writeMotorPin(MOTOR_3_PINS[0], 0);
  writeMotorPin(MOTOR_3_PINS[1], 0);
  writeMotorPin(MOTOR_4_PINS[0], 0);
  writeMotorPin(MOTOR_4_PINS[1], 0);
${body ? indentArduino(body) : "  // Add blocks to generate Arduino code here."}
}

void loop() {
  // The Blockly program runs once in setup. Use repeat blocks for repeated motion.
}
`;
}

const workspace = Blockly.inject("blocklyDiv", {
  toolbox: document.getElementById("toolbox"),
  trashcan: true,
  scrollbars: true,
  grid: { spacing: 24, length: 3, colour: "#d9e2ea", snap: true },
  zoom: { controls: true, wheel: true, startScale: 0.9 },
});

function updateGeneratedCode() {
  generatedCode.value = workspaceToArduinoSource();
}

function saveWorkspaceToLocal() {
  localStorage.setItem(WORKSPACE_STORAGE_KEY, JSON.stringify(Blockly.serialization.workspaces.save(workspace)));
}

function restoreWorkspaceFromLocal() {
  const raw = localStorage.getItem(WORKSPACE_STORAGE_KEY);
  if (!raw) {
    return;
  }
  try {
    Blockly.serialization.workspaces.load(JSON.parse(raw), workspace);
  } catch (error) {
    appendLog(`! workspace restore failed: ${error.message}`);
  }
}

workspace.addChangeListener(() => {
  updateGeneratedCode();
  saveWorkspaceToLocal();
});

function renderMonitors() {
  if (monitors.length === 0) {
    monitorList.innerHTML = "<div class='hint'>추가된 모니터가 없습니다.</div>";
    return;
  }

  monitorList.innerHTML = monitors.map((monitor) => `
    <div class="monitor-item">
      <div>${monitor.type.toUpperCase()} ${monitor.pin}</div>
      <div class="monitor-value">${monitor.value ?? "-"}</div>
      <button data-remove-monitor="${monitor.id}">삭제</button>
    </div>
  `).join("");
}

async function pollMonitors() {
  if (!port || isProgramRunning || monitors.length === 0) {
    return;
  }
  for (const monitor of monitors) {
    try {
      monitor.value = monitor.type === "analog" ? await arduino.analogRead(monitor.pin) : await arduino.digitalRead(monitor.pin);
    } catch (error) {
      monitor.value = "ERR";
    }
  }
  renderMonitors();
}

function startMonitorLoop() {
  stopMonitorLoop();
  monitorTimer = setInterval(() => {
    pollMonitors();
  }, 700);
}

function stopMonitorLoop() {
  if (monitorTimer) {
    clearInterval(monitorTimer);
    monitorTimer = null;
  }
}

async function runWorkspace() {
  if (isProgramRunning) {
    return;
  }
  await arduino.ensureConnected();
  stopRequested = false;
  isProgramRunning = true;
  setRunState("실행 중");
  setProgramButtons(true);
  try {
    const code = jsGenerator.workspaceToCode(workspace);
    updateGeneratedCode();
    const AsyncFunction = Object.getPrototypeOf(async function() {}).constructor;
    const fn = new AsyncFunction("arduino", code);
    await fn(arduino);
    setRunState("완료");
  } catch (error) {
    setRunState("오류");
    appendLog(`! program error: ${error.message}`);
  } finally {
    isProgramRunning = false;
    setProgramButtons(false);
    if (!stopRequested && runState.textContent !== "오류") {
      setRunState("대기");
    }
  }
}

fillSelect(document.getElementById("pinModePin"), DIGITAL_PINS);
fillSelect(document.getElementById("pwmPin"), PWM_PINS);
fillOptionSelect(document.getElementById("servoPin"), SERVO_PIN_OPTIONS);
fillSelect(document.getElementById("analogPin"), ANALOG_PINS);
fillOptionSelect(document.getElementById("motorSelect"), DC_MOTORS);
fillOptionSelect(document.getElementById("motorDirection"), MOTOR_DIRECTIONS);
fillSelect(monitorPin, ANALOG_PINS);

monitorType.addEventListener("change", () => {
  fillSelect(monitorPin, monitorType.value === "analog" ? ANALOG_PINS : DIGITAL_PINS);
});

firmwareProject.addEventListener("change", syncSelectedProjectInfo);

document.getElementById("refreshPortsBtn").addEventListener("click", async () => {
  try {
    await loadFirmwarePorts();
  } catch (error) {
    appendLog(`! port refresh failed: ${error.message}`);
  }
});

document.getElementById("compileFirmwareBtn").addEventListener("click", async () => {
  try {
    await runFirmwareAction("compile");
  } catch (error) {
    // Error already logged.
  }
});

document.getElementById("uploadFirmwareBtn").addEventListener("click", async () => {
  try {
    await runFirmwareAction("upload");
  } catch (error) {
    // Error already logged.
  }
});

document.getElementById("recoverFirmwareBtn").addEventListener("click", async () => {
  try {
    await runFirmwareAction("recover");
  } catch (error) {
    // Error already logged.
  }
});

document.getElementById("runBtn").addEventListener("click", async () => {
  try {
    await runWorkspace();
  } catch (error) {
    appendLog(`! run failed: ${error.message}`);
  }
});

document.getElementById("stopBtn").addEventListener("click", () => {
  stopRequested = true;
  setRunState("중지 요청");
});

connectBtn.addEventListener("click", async () => {
  try {
    await connectSerial();
  } catch (error) {
    appendLog(`! connect failed: ${error.message}`);
    firmwareInfo.textContent = "연결 실패";
    setConnectionState(false);
  }
});

disconnectBtn.addEventListener("click", async () => {
  await disconnectSerial();
  appendLog("Disconnected");
});

document.getElementById("applyModeBtn").addEventListener("click", async () => {
  try {
    await arduino.pinMode(document.getElementById("pinModePin").value, document.getElementById("pinModeValue").value);
  } catch (error) {
    appendLog(`! pin mode failed: ${error.message}`);
  }
});

document.getElementById("readDigitalBtn").addEventListener("click", async () => {
  try {
    appendLog(`digital read = ${await arduino.digitalRead(document.getElementById("pinModePin").value)}`);
  } catch (error) {
    appendLog(`! digital read failed: ${error.message}`);
  }
});

document.getElementById("writeHighBtn").addEventListener("click", async () => {
  try {
    await arduino.digitalWrite(document.getElementById("pinModePin").value, 1);
  } catch (error) {
    appendLog(`! write high failed: ${error.message}`);
  }
});

document.getElementById("writeLowBtn").addEventListener("click", async () => {
  try {
    await arduino.digitalWrite(document.getElementById("pinModePin").value, 0);
  } catch (error) {
    appendLog(`! write low failed: ${error.message}`);
  }
});

document.getElementById("applyPwmBtn").addEventListener("click", async () => {
  try {
    await arduino.pwmWrite(document.getElementById("pwmPin").value, Number(document.getElementById("pwmValue").value));
  } catch (error) {
    appendLog(`! pwm failed: ${error.message}`);
  }
});

document.getElementById("applyServoBtn").addEventListener("click", async () => {
  try {
    await arduino.servoWrite(document.getElementById("servoPin").value, Number(document.getElementById("servoAngle").value));
  } catch (error) {
    appendLog(`! servo failed: ${error.message}`);
  }
});

document.getElementById("applyMotorBtn").addEventListener("click", async () => {
  try {
    await arduino.motorWrite(
      document.getElementById("motorSelect").value,
      document.getElementById("motorDirection").value,
      Number(document.getElementById("motorSpeed").value)
    );
  } catch (error) {
    appendLog(`! motor failed: ${error.message}`);
  }
});

document.getElementById("stopMotorBtn").addEventListener("click", async () => {
  try {
    await arduino.motorWrite(document.getElementById("motorSelect").value, "STOP", 0);
  } catch (error) {
    appendLog(`! motor stop failed: ${error.message}`);
  }
});

document.getElementById("readAnalogBtn").addEventListener("click", async () => {
  try {
    appendLog(`analog read = ${await arduino.analogRead(document.getElementById("analogPin").value)}`);
  } catch (error) {
    appendLog(`! analog read failed: ${error.message}`);
  }
});

document.getElementById("addMonitorBtn").addEventListener("click", () => {
  const type = monitorType.value;
  const pin = monitorPin.value;
  if (monitors.some((monitor) => monitor.type === type && monitor.pin === pin)) {
    return;
  }
  monitors.push({ id: crypto.randomUUID(), type, pin, value: null });
  renderMonitors();
  pollMonitors();
});

document.getElementById("refreshMonitorBtn").addEventListener("click", () => {
  pollMonitors();
});

monitorList.addEventListener("click", (event) => {
  const target = event.target;
  if (!(target instanceof HTMLElement)) {
    return;
  }
  const id = target.dataset.removeMonitor;
  if (!id) {
    return;
  }
  monitors = monitors.filter((monitor) => monitor.id !== id);
  renderMonitors();
});

document.getElementById("saveBtn").addEventListener("click", () => {
  const blob = new Blob([JSON.stringify(Blockly.serialization.workspaces.save(workspace), null, 2)], { type: "application/json" });
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement("a");
  anchor.href = url;
  anchor.download = "aimakeware-arduino-workspace.json";
  anchor.click();
  URL.revokeObjectURL(url);
});

document.getElementById("loadBtn").addEventListener("click", () => {
  workspaceFileInput.click();
});

workspaceFileInput.addEventListener("change", async (event) => {
  const file = event.target.files[0];
  if (!file) {
    return;
  }
  const text = await file.text();
  workspace.clear();
  Blockly.serialization.workspaces.load(JSON.parse(text), workspace);
  updateGeneratedCode();
  saveWorkspaceToLocal();
});

document.getElementById("clearBtn").addEventListener("click", () => {
  workspace.clear();
  updateGeneratedCode();
  saveWorkspaceToLocal();
});

navigator.serial?.addEventListener?.("disconnect", async () => {
  appendLog("! serial device disconnected");
  await disconnectSerial();
});

restoreWorkspaceFromLocal();
updateGeneratedCode();
renderMonitors();
setConnectionState(false);
setModeInfo("확인 전");
setRunState("대기");
setProgramButtons(false);
setFirmwareState("대기");
setFirmwareBusyState(false);

Promise.all([loadFirmwareProjects(), loadFirmwarePorts()]).catch((error) => {
  appendLog(`! firmware setup failed: ${error.message}`);
});
