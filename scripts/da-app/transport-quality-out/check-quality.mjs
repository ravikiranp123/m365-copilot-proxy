import fs from "node:fs";
import vm from "node:vm";
import { spawnSync } from "node:child_process";

const file = process.argv[2];
const rows = JSON.parse(fs.readFileSync(file, "utf8"));

const records = Array.isArray(rows) ? rows : (
  rows.results ?? rows.rows ?? []
);

function extractCode(text, language) {
  const fences = [...text.matchAll(/```(?:javascript|js|python|py)?\s*\n([\s\S]*?)```/g)];
  return fences.length ? fences[0][1] : text;
}

function checkFizzBuzz(response) {
  const context = vm.createContext({});
  const code = extractCode(response, "javascript");

  vm.runInContext(code, context, { timeout: 1000 });

  const actual = vm.runInContext("fizzBuzz(30)", context, { timeout: 1000 });

  const expected = Array.from({ length: 30 }, (_, i) => {
    const n = i + 1;
    return n % 15 === 0 ? "FizzBuzz" :
      n % 3 === 0 ? "Fizz" :
      n % 5 === 0 ? "Buzz" : String(n);
  });

  return JSON.stringify(actual) === JSON.stringify(expected);
}

function checkPython(response) {
  const code = extractCode(response, "python");

  const test = `
${code}

assert binary_search([], 1) == -1
assert binary_search([7], 7) == 0
assert binary_search([7], 8) == -1
assert binary_search([1,3,5,7,9], 1) == 0
assert binary_search([1,3,5,7,9], 5) == 2
assert binary_search([1,3,5,7,9], 9) == 4
assert binary_search([1,3,5,7,9], 4) == -1
assert binary_search([1,2,3,4,5,6], 6) == 5
`;

  const result = spawnSync("python3", ["-I", "-c", test], {
    encoding: "utf8",
    timeout: 3000
  });

  return result.status === 0;
}

console.log("=== Executable correctness ===");

for (const row of records) {
  let passed = false;
  let error = null;

  try {
    if (row.questionId === "fizzbuzz") {
      passed = checkFizzBuzz(row.response);
    } else if (row.questionId === "binary-search") {
      passed = checkPython(row.response);
    } else if (row.questionId === "prime-check") {
      passed = row.response.trim().toLowerCase() === "yes";
    } else {
      continue;
    }
  } catch (e) {
    error = e.message;
  }

  console.log(JSON.stringify({
    question: row.questionId,
    transport: row.transport,
    passed,
    error
  }));
}
