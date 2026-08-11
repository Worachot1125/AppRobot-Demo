const axios = require("axios");

// NC-400 input-only endpoint. Replace the host with the onsite controller IP
// before enabling a consumer of this service.
const IO_READ_URL = "http://ip/2/";
const READ_COMMAND = "s=----";
const IO_TIMEOUT_MS = 1000;

async function readRawBits() {
  const { data } = await axios.get(`${IO_READ_URL}?${READ_COMMAND}`, {
    timeout: IO_TIMEOUT_MS,
  });
  return data.toString().trim().replace(/\r\n/g, "").replace(/\s/g, "").slice(0, 8).padStart(8, "0");
}

function parseBits(bits) {
  return {
    outputs: bits.slice(0, 4).split("").map((bit) => bit === "1"),
    inputs: bits.slice(4, 8).split("").map((bit) => bit === "1"),
  };
}

async function readPalletSensorStatus() {
  const bits = await readRawBits();
  const parsed = parseBits(bits);
  return {
    rawBits: bits,
    outputs: parsed.outputs,
    inputs: parsed.inputs,
    palletA: parsed.inputs[0],
    palletB: parsed.inputs[1],
    palletC: parsed.inputs[2],
  };
}

module.exports = {
  readPalletSensorStatus,
  readRawBits,
  parseBits,
  IO_READ_URL,
  READ_COMMAND,
};
