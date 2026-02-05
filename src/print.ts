import { exec } from "node:child_process";
import { promisify } from "node:util";
import * as fs from "node:fs";
import * as path from "node:path";
import * as os from "node:os";

const execAsync = promisify(exec);

/**
 * Detected platform for printing
 */
type PrintPlatform = "cups" | "wsl" | "windows";

function detectPlatform(): PrintPlatform {
  if (process.platform === "win32") {
    return "windows";
  }
  if (os.release().toLowerCase().includes("microsoft")) {
    return "wsl";
  }
  return "cups";
}

const platform = detectPlatform();

/**
 * Represents a printer with its details
 */
export interface Printer {
  name: string;
  uri: string;
  status: string;
  isDefault: boolean;
  isUSB: boolean;
  description?: string;
}

/**
 * Options for printing an image
 */
export interface PrintOptions {
  /** Number of copies to print */
  copies?: number;
  /** Media/paper size (e.g., 'Letter', 'A4', '4x6') */
  media?: string;
  /** Print in grayscale */
  grayscale?: boolean;
  /** Fit image to page */
  fitToPage?: boolean;
  /** Additional CUPS options as key-value pairs */
  cupOptions?: Record<string, string>;
}

// ---------------------------------------------------------------------------
// CUPS (macOS / Linux) implementation
// ---------------------------------------------------------------------------

async function cups_getAllPrinters(): Promise<Printer[]> {
  try {
    const { stdout: printerList } = await execAsync("lpstat -p -d");
    const { stdout: printerDevices } = await execAsync("lpstat -v");

    const printers: Printer[] = [];
    const lines = printerList.split("\n");
    const deviceLines = printerDevices.split("\n");

    let defaultPrinter = "";
    const defaultMatch = printerList.match(/system default destination: (.+)/);
    if (defaultMatch) {
      defaultPrinter = defaultMatch[1];
    }

    for (const line of lines) {
      const match = line.match(/printer (.+?) (.*)/);
      if (match) {
        const printerName = match[1];
        const status = match[2] || "unknown";

        const deviceLine = deviceLines.find((d) => d.includes(printerName));
        let uri = "";
        let isUSB = false;

        if (deviceLine) {
          const uriMatch = deviceLine.match(/device for (.+?): (.+)/);
          if (uriMatch) {
            uri = uriMatch[2];
            isUSB = uri.toLowerCase().includes("usb");
          }
        }

        printers.push({
          name: printerName,
          uri,
          status,
          isDefault: printerName === defaultPrinter,
          isUSB,
          description: status,
        });
      }
    }

    return printers;
  } catch (error) {
    throw new Error(
      `Failed to get printers: ${
        error instanceof Error ? error.message : String(error)
      }`
    );
  }
}

async function cups_isPrinterEnabled(printerName: string): Promise<boolean> {
  try {
    const { stdout } = await execAsync(`lpstat -p "${printerName}"`);
    const isDisabled =
      stdout.toLowerCase().includes("disabled") ||
      stdout.toLowerCase().includes("paused");
    return !isDisabled;
  } catch (error) {
    throw new Error(
      `Failed to check printer status: ${
        error instanceof Error ? error.message : String(error)
      }`
    );
  }
}

async function cups_enablePrinter(printerName: string): Promise<string> {
  try {
    await execAsync(`cupsenable "${printerName}"`);
    await execAsync(`cupsaccept "${printerName}"`);
    return `Printer "${printerName}" has been enabled and is now accepting jobs`;
  } catch (error) {
    throw new Error(
      `Failed to enable printer: ${
        error instanceof Error ? error.message : String(error)
      }`
    );
  }
}

async function cups_getPrinterInfo(printerName: string): Promise<string> {
  try {
    const { stdout } = await execAsync(`lpoptions -p "${printerName}" -l`);
    return stdout;
  } catch (error) {
    throw new Error(
      `Failed to get printer info: ${
        error instanceof Error ? error.message : String(error)
      }`
    );
  }
}

function cups_buildPrintCommand(
  printerName: string,
  imagePath: string,
  options: PrintOptions = {}
): string {
  const args: string[] = ["lp"];
  args.push("-d", `"${printerName}"`);

  if (options.copies && options.copies > 1) {
    args.push("-n", options.copies.toString());
  }
  if (options.media) {
    args.push("-o", `media=${options.media}`);
  }
  if (options.grayscale) {
    args.push("-o", "ColorModel=Gray");
  }
  if (options.fitToPage) {
    args.push("-o", "fit-to-page");
  }
  if (options.cupOptions) {
    for (const [key, value] of Object.entries(options.cupOptions)) {
      args.push("-o", `${key}=${value}`);
    }
  }
  args.push(`"${imagePath}"`);
  return args.join(" ");
}

async function cups_printImage(
  printerName: string,
  imagePath: string,
  options: PrintOptions = {}
): Promise<string> {
  const command = cups_buildPrintCommand(printerName, imagePath, options);
  const { stdout } = await execAsync(command);
  const jobMatch = stdout.match(/request id is .+-(\d+)/);
  return jobMatch ? jobMatch[1] : stdout.trim();
}

async function cups_getPrintJobStatus(jobId?: string): Promise<string> {
  try {
    const command = jobId ? `lpq ${jobId}` : "lpq";
    const { stdout } = await execAsync(command);
    return stdout;
  } catch (error) {
    throw new Error(
      `Failed to get job status: ${
        error instanceof Error ? error.message : String(error)
      }`
    );
  }
}

async function cups_cancelPrintJob(jobId: string): Promise<void> {
  try {
    await execAsync(`cancel ${jobId}`);
  } catch (error) {
    throw new Error(
      `Failed to cancel job: ${
        error instanceof Error ? error.message : String(error)
      }`
    );
  }
}

// ---------------------------------------------------------------------------
// Native Windows implementation (PowerShell)
// ---------------------------------------------------------------------------

/** Escape single quotes for PowerShell string literals */
function psEscape(s: string): string {
  return s.replace(/'/g, "''");
}

async function win_getAllPrinters(): Promise<Printer[]> {
  try {
    const cmd = `powershell -NoProfile -Command "Get-Printer | Select-Object Name,PortName,PrinterStatus,IsDefault | ConvertTo-Json -Compress"`;
    const { stdout } = await execAsync(cmd);

    if (!stdout.trim()) {
      return [];
    }

    // PowerShell returns a single object (not array) when there's only one printer
    const raw = JSON.parse(stdout.trim());
    const items: Array<{
      Name: string;
      PortName: string;
      PrinterStatus: number;
      IsDefault: boolean;
    }> = Array.isArray(raw) ? raw : [raw];

    return items.map((p) => {
      const portLower = (p.PortName ?? "").toLowerCase();
      const isUSB = portLower.includes("usb");
      // PrinterStatus: 0 = Normal, 1 = Paused, etc.
      const statusText = p.PrinterStatus === 0 ? "idle" : `status ${p.PrinterStatus}`;
      return {
        name: p.Name,
        uri: p.PortName ?? "",
        status: statusText,
        isDefault: !!p.IsDefault,
        isUSB,
        description: statusText,
      };
    });
  } catch (error) {
    throw new Error(
      `Failed to get printers: ${
        error instanceof Error ? error.message : String(error)
      }`
    );
  }
}

async function win_isPrinterEnabled(printerName: string): Promise<boolean> {
  try {
    const cmd = `powershell -NoProfile -Command "(Get-Printer -Name '${psEscape(printerName)}').PrinterStatus"`;
    const { stdout } = await execAsync(cmd);
    const status = parseInt(stdout.trim(), 10);
    // 0 = Normal, 1 = Paused
    return status === 0;
  } catch (error) {
    throw new Error(
      `Failed to check printer status: ${
        error instanceof Error ? error.message : String(error)
      }`
    );
  }
}

async function win_enablePrinter(printerName: string): Promise<string> {
  try {
    await execAsync(
      `powershell -NoProfile -Command "Set-Printer -Name '${psEscape(printerName)}' -PrinterStatus Normal"`
    );
    return `Printer "${printerName}" has been enabled and is now accepting jobs`;
  } catch (error) {
    // Try alternative approach using Resume-Printer (available on some Windows versions)
    try {
      await execAsync(
        `powershell -NoProfile -Command "Resume-Printer -Name '${psEscape(printerName)}'"`
      );
      return `Printer "${printerName}" has been resumed`;
    } catch {
      throw new Error(
        `Failed to enable printer: ${
          error instanceof Error ? error.message : String(error)
        }`
      );
    }
  }
}

async function win_getPrinterInfo(printerName: string): Promise<string> {
  try {
    const cmd = `powershell -NoProfile -Command "Get-Printer -Name '${psEscape(printerName)}' | Format-List *"`;
    const { stdout } = await execAsync(cmd);
    return stdout;
  } catch (error) {
    throw new Error(
      `Failed to get printer info: ${
        error instanceof Error ? error.message : String(error)
      }`
    );
  }
}

async function win_printImage(
  printerName: string,
  imagePath: string,
  _options: PrintOptions = {}
): Promise<string> {
  // Use Start-Process with PrintTo verb to send to a specific printer
  const cmd =
    `powershell -NoProfile -Command "Start-Process -FilePath '${psEscape(imagePath)}' ` +
    `-Verb PrintTo -ArgumentList '\\\"${psEscape(printerName)}\\\"' -WindowStyle Hidden"`;

  await execAsync(cmd, { timeout: 30000 });

  // Windows PrintTo doesn't return a job ID; generate a synthetic one
  return `win-print-${Date.now()}`;
}

async function win_getPrintJobStatus(jobId?: string): Promise<string> {
  try {
    if (jobId) {
      // For synthetic job IDs we can't query a specific job; list all
      const cmd = `powershell -NoProfile -Command "Get-PrintJob -PrinterName * | Select-Object Id,JobStatus,DocumentName | ConvertTo-Json -Compress"`;
      const { stdout } = await execAsync(cmd);
      return stdout || "No active print jobs";
    }
    const cmd = `powershell -NoProfile -Command "Get-PrintJob -PrinterName * | Select-Object Id,PrinterName,JobStatus,DocumentName | ConvertTo-Json -Compress"`;
    const { stdout } = await execAsync(cmd);
    return stdout || "No active print jobs";
  } catch (error) {
    throw new Error(
      `Failed to get job status: ${
        error instanceof Error ? error.message : String(error)
      }`
    );
  }
}

async function win_cancelPrintJob(jobId: string): Promise<void> {
  try {
    // If it's our synthetic ID, cancel all jobs for all printers
    if (jobId.startsWith("win-print-")) {
      await execAsync(
        `powershell -NoProfile -Command "Get-Printer | ForEach-Object { Get-PrintJob -PrinterName $_.Name -ErrorAction SilentlyContinue | Remove-PrintJob -ErrorAction SilentlyContinue }"`
      );
    } else {
      // Try to cancel a numeric job ID across all printers
      await execAsync(
        `powershell -NoProfile -Command "Get-Printer | ForEach-Object { Remove-PrintJob -PrinterName $_.Name -ID ${jobId} -ErrorAction SilentlyContinue }"`
      );
    }
  } catch (error) {
    throw new Error(
      `Failed to cancel job: ${
        error instanceof Error ? error.message : String(error)
      }`
    );
  }
}

// ---------------------------------------------------------------------------
// WSL implementation (print through Windows from WSL)
// ---------------------------------------------------------------------------

async function wsl_getAllPrinters(): Promise<Printer[]> {
  try {
    const cmd = `/mnt/c/Windows/System32/WindowsPowerShell/v1.0/powershell.exe -NoProfile -Command "Get-Printer | Select-Object Name,PortName,PrinterStatus,IsDefault | ConvertTo-Json -Compress"`;
    const { stdout } = await execAsync(cmd);

    if (!stdout.trim()) {
      return [];
    }

    const raw = JSON.parse(stdout.trim());
    const items: Array<{
      Name: string;
      PortName: string;
      PrinterStatus: number;
      IsDefault: boolean;
    }> = Array.isArray(raw) ? raw : [raw];

    return items.map((p) => {
      const portLower = (p.PortName ?? "").toLowerCase();
      const isUSB = portLower.includes("usb");
      const statusText = p.PrinterStatus === 0 ? "idle" : `status ${p.PrinterStatus}`;
      return {
        name: p.Name,
        uri: p.PortName ?? "",
        status: statusText,
        isDefault: !!p.IsDefault,
        isUSB,
        description: statusText,
      };
    });
  } catch (error) {
    throw new Error(
      `Failed to get printers via WSL: ${
        error instanceof Error ? error.message : String(error)
      }`
    );
  }
}

async function wsl_isPrinterEnabled(printerName: string): Promise<boolean> {
  try {
    const cmd = `/mnt/c/Windows/System32/WindowsPowerShell/v1.0/powershell.exe -NoProfile -Command "(Get-Printer -Name '${psEscape(printerName)}').PrinterStatus"`;
    const { stdout } = await execAsync(cmd);
    const status = parseInt(stdout.trim(), 10);
    return status === 0;
  } catch (error) {
    throw new Error(
      `Failed to check printer status via WSL: ${
        error instanceof Error ? error.message : String(error)
      }`
    );
  }
}

async function wsl_enablePrinter(printerName: string): Promise<string> {
  try {
    await execAsync(
      `/mnt/c/Windows/System32/WindowsPowerShell/v1.0/powershell.exe -NoProfile -Command "Set-Printer -Name '${psEscape(printerName)}' -PrinterStatus Normal"`
    );
    return `Printer "${printerName}" has been enabled via WSL`;
  } catch (error) {
    throw new Error(
      `Failed to enable printer via WSL: ${
        error instanceof Error ? error.message : String(error)
      }`
    );
  }
}

// ---------------------------------------------------------------------------
// Public API — dispatches to the right platform
// ---------------------------------------------------------------------------

/**
 * Get a list of all available printers
 * @returns Array of printer objects
 */
export async function getAllPrinters(): Promise<Printer[]> {
  if (platform === "windows") return win_getAllPrinters();
  if (platform === "wsl") return wsl_getAllPrinters();
  return cups_getAllPrinters();
}

/**
 * Get all USB-connected printers
 * @returns Array of USB printer objects
 */
export async function getUSBPrinters(): Promise<Printer[]> {
  const allPrinters = await getAllPrinters();
  return allPrinters.filter((p) => p.isUSB);
}

/**
 * Check if a printer is accepting jobs (not paused/disabled)
 * @param printerName Name of the printer
 * @returns True if printer is enabled and accepting jobs
 */
export async function isPrinterEnabled(printerName: string): Promise<boolean> {
  if (platform === "windows") return win_isPrinterEnabled(printerName);
  if (platform === "wsl") return wsl_isPrinterEnabled(printerName);
  return cups_isPrinterEnabled(printerName);
}

/**
 * Enable/resume a printer that is paused or disabled
 * @param printerName Name of the printer to enable
 * @returns Success message
 */
export async function enablePrinter(printerName: string): Promise<string> {
  if (platform === "windows") return win_enablePrinter(printerName);
  if (platform === "wsl") return wsl_enablePrinter(printerName);
  return cups_enablePrinter(printerName);
}

/**
 * Check printer status and optionally enable it if paused
 * @param printerName Name of the printer
 * @param autoEnable Whether to automatically enable if paused (default: true)
 * @returns Object with status info
 */
export async function checkAndResumePrinter(
  printerName: string,
  autoEnable: boolean = true
): Promise<{ wasEnabled: boolean; message: string }> {
  const isEnabled = await isPrinterEnabled(printerName);

  if (isEnabled) {
    return {
      wasEnabled: true,
      message: `Printer "${printerName}" is ready`,
    };
  }

  if (autoEnable) {
    const message = await enablePrinter(printerName);
    return {
      wasEnabled: false,
      message: `${message} (was paused/disabled)`,
    };
  }

  return {
    wasEnabled: false,
    message: `Printer "${printerName}" is paused/disabled`,
  };
}

/**
 * Get detailed information about a specific printer
 * @param printerName Name of the printer
 * @returns Printer details including supported options
 */
export async function getPrinterInfo(printerName: string): Promise<string> {
  if (platform === "windows") return win_getPrinterInfo(printerName);
  if (platform === "cups") return cups_getPrinterInfo(printerName);
  // WSL falls back to Windows info
  return win_getPrinterInfo(printerName);
}

/**
 * Check if a file exists and is readable
 * @param filePath Path to the file
 */
async function validateImageFile(filePath: string): Promise<void> {
  try {
    await fs.promises.access(filePath, fs.constants.R_OK);
    const ext = path.extname(filePath).toLowerCase();
    const supportedFormats = [
      ".png",
      ".jpg",
      ".jpeg",
      ".gif",
      ".pdf",
      ".tiff",
      ".tif",
    ];

    if (!supportedFormats.includes(ext)) {
      throw new Error(
        `Unsupported file format: ${ext}. Supported formats: ${supportedFormats.join(
          ", "
        )}`
      );
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      throw new Error(`File not found: ${filePath}`);
    }
    throw error;
  }
}

/**
 * Print an image to a specific printer
 * @param printerName Name of the printer to use
 * @param imagePathOrBuffer Path to the image file or a Buffer containing the image data
 * @param options Optional print settings
 * @returns Job ID of the print job
 */
export async function printImage(
  printerName: string,
  imagePathOrBuffer: string | Buffer,
  options: PrintOptions = {}
): Promise<string> {
  let tempFilePath: string | null = null;
  let imagePath: string;

  try {
    // Handle Buffer input by creating a temporary file
    if (Buffer.isBuffer(imagePathOrBuffer)) {
      const tempDir = os.tmpdir();
      const timestamp = Date.now();
      const randomId = Math.random().toString(36).substring(7);
      tempFilePath = path.join(
        tempDir,
        `print-temp-${timestamp}-${randomId}.png`
      );
      await fs.promises.writeFile(tempFilePath, imagePathOrBuffer);
      imagePath = tempFilePath;
    } else {
      await validateImageFile(imagePathOrBuffer);
      imagePath = imagePathOrBuffer;
    }

    // Check if printer exists
    const printers = await getAllPrinters();
    const printer = printers.find((p) => p.name === printerName);

    if (!printer) {
      throw new Error(`Printer not found: ${printerName}`);
    }

    let jobId: string;
    if (platform === "windows") {
      jobId = await win_printImage(printerName, imagePath, options);
    } else if (platform === "cups") {
      jobId = await cups_printImage(printerName, imagePath, options);
    } else {
      // WSL – handled by printToUSB's WSL path; shouldn't normally reach here
      jobId = await cups_printImage(printerName, imagePath, options);
    }

    return jobId;
  } catch (error) {
    throw new Error(
      `Failed to print: ${
        error instanceof Error ? error.message : String(error)
      }`
    );
  } finally {
    if (tempFilePath) {
      try {
        await fs.promises.unlink(tempFilePath);
      } catch (error) {
        console.warn(
          `Warning: Could not delete temporary file: ${tempFilePath}`
        );
      }
    }
  }
}

/**
 * Print an image to the first available USB printer
 * @param imagePathOrBuffer Path to the image file or a Buffer containing the image data
 * @param options Optional print settings
 * @returns Object containing printer name and job ID
 */
export async function printToUSB(
  imagePathOrBuffer: string | Buffer,
  options: PrintOptions = {}
): Promise<{ printerName: string; jobId: string }> {
  if (platform === "wsl") {
    return printToWindowsFromWSL(imagePathOrBuffer);
  }

  if (platform === "windows") {
    return printToWindowsNative(imagePathOrBuffer, options);
  }

  // CUPS path (macOS / Linux)
  const usbPrinters = await getUSBPrinters();

  if (usbPrinters.length === 0) {
    throw new Error("No USB printers found");
  }

  const printer = usbPrinters.find((p) => p.isDefault) || usbPrinters[0];
  const jobId = await printImage(printer.name, imagePathOrBuffer, options);

  return {
    printerName: printer.name,
    jobId,
  };
}

/**
 * Print from native Windows to the first available printer
 */
async function printToWindowsNative(
  imagePathOrBuffer: string | Buffer,
  options: PrintOptions = {}
): Promise<{ printerName: string; jobId: string }> {
  let imagePath: string;
  let tempFilePath: string | null = null;

  try {
    if (Buffer.isBuffer(imagePathOrBuffer)) {
      const tempDir = os.tmpdir();
      const timestamp = Date.now();
      const randomId = Math.random().toString(36).substring(7);
      tempFilePath = path.join(
        tempDir,
        `sticker-${timestamp}-${randomId}.png`
      );
      await fs.promises.writeFile(tempFilePath, imagePathOrBuffer);
      imagePath = tempFilePath;
    } else {
      await validateImageFile(imagePathOrBuffer);
      imagePath = imagePathOrBuffer;
    }

    // Find a printer — prefer USB, then default, then first available
    const allPrinters = await getAllPrinters();
    if (allPrinters.length === 0) {
      throw new Error("No printers found on this Windows system");
    }

    const usbPrinter = allPrinters.find((p) => p.isUSB);
    const defaultPrinter = allPrinters.find((p) => p.isDefault);
    const printer = usbPrinter || defaultPrinter || allPrinters[0];

    const jobId = await win_printImage(printer.name, imagePath, options);

    // Cleanup temp file after a delay (give the print spooler time to read it)
    if (tempFilePath) {
      const pathToClean = tempFilePath;
      setTimeout(async () => {
        try {
          await fs.promises.unlink(pathToClean);
        } catch {
          // Ignore cleanup errors
        }
      }, 10000);
    }

    return { printerName: printer.name, jobId };
  } catch (error) {
    if (tempFilePath) {
      try {
        await fs.promises.unlink(tempFilePath);
      } catch {
        // Ignore cleanup errors
      }
    }
    throw new Error(
      `Failed to print on Windows: ${
        error instanceof Error ? error.message : String(error)
      }`
    );
  }
}

/**
 * Print from WSL using Windows printer (Bluetooth or USB)
 * Uses PowerShell's PrintTo verb for reliable printing to Windows printers
 */
async function printToWindowsFromWSL(
  imagePathOrBuffer: string | Buffer
): Promise<{ printerName: string; jobId: string }> {
  let imagePath: string;
  let tempFilePath: string | null = null;

  // Try to find the best printer via WSL → Windows bridge
  let printerName = "PM-241-BT"; // fallback default
  try {
    const wslPrinters = await wsl_getAllPrinters();
    const usbPrinter = wslPrinters.find((p) => p.isUSB);
    const defaultPrinter = wslPrinters.find((p) => p.isDefault);
    if (usbPrinter) {
      printerName = usbPrinter.name;
    } else if (defaultPrinter) {
      printerName = defaultPrinter.name;
    } else if (wslPrinters.length > 0) {
      printerName = wslPrinters[0].name;
    }
  } catch {
    // Fall back to hardcoded printer name
  }

  try {
    // Save to Windows-accessible temp location
    if (Buffer.isBuffer(imagePathOrBuffer)) {
      const timestamp = Date.now();
      tempFilePath = `/mnt/c/temp/sticker-${timestamp}.png`;
      await fs.promises.mkdir("/mnt/c/temp", { recursive: true });
      await fs.promises.writeFile(tempFilePath, imagePathOrBuffer);
      imagePath = tempFilePath;
    } else {
      imagePath = imagePathOrBuffer;
    }

    // Convert WSL path to Windows path
    const winPath = imagePath
      .replace(/^\/mnt\/([a-z])/, (_, drive: string) => `${drive.toUpperCase()}:`)
      .replace(/\//g, "\\");

    // Verify printer exists in Windows
    const checkPrinterCmd = `/mnt/c/Windows/System32/WindowsPowerShell/v1.0/powershell.exe -NoProfile -Command "Get-Printer -Name '${psEscape(printerName)}' -ErrorAction Stop | Select-Object -ExpandProperty Name"`;

    try {
      const { stdout } = await execAsync(checkPrinterCmd);
      if (!stdout.trim().includes(printerName)) {
        throw new Error("Printer verification failed");
      }
    } catch (error) {
      throw new Error(
        `Printer '${printerName}' not found in Windows.\n` +
          `Please ensure your printer is:\n` +
          `  1. Paired via Bluetooth or connected via USB in Windows Settings\n` +
          `  2. Installed and visible in Windows printer settings\n` +
          `  3. Set as ready/online (not paused)`
      );
    }

    // Print using PowerShell Start-Process with PrintTo verb
    const printCmd =
      `/mnt/c/Windows/System32/WindowsPowerShell/v1.0/powershell.exe -NoProfile -Command ` +
      `"Start-Process -FilePath '${winPath}' -Verb PrintTo -ArgumentList '\\"${psEscape(printerName)}\\"' -WindowStyle Hidden"`;

    await execAsync(printCmd, { timeout: 30000 });

    const jobId = `wsl-print-${Date.now()}`;

    // Cleanup after a delay
    if (tempFilePath) {
      const pathToClean = tempFilePath;
      setTimeout(async () => {
        try {
          await fs.promises.unlink(pathToClean);
        } catch {
          // Ignore cleanup errors
        }
      }, 10000);
    }

    return { printerName, jobId };
  } catch (error) {
    if (tempFilePath) {
      try {
        await fs.promises.unlink(tempFilePath);
      } catch {
        // Ignore cleanup errors
      }
    }

    throw new Error(
      `Failed to print from WSL: ${
        error instanceof Error ? error.message : String(error)
      }`
    );
  }
}

/**
 * Get the status of a print job
 * @param jobId Optional job ID. If not provided, shows all jobs
 * @returns Print queue status
 */
export async function getPrintJobStatus(jobId?: string): Promise<string> {
  if (platform === "windows") return win_getPrintJobStatus(jobId);
  return cups_getPrintJobStatus(jobId);
}

/**
 * Cancel a print job
 * @param jobId Job ID to cancel, or printer name to cancel all jobs
 */
export async function cancelPrintJob(jobId: string): Promise<void> {
  if (platform === "windows") return win_cancelPrintJob(jobId);
  return cups_cancelPrintJob(jobId);
}

/**
 * List all available media sizes for a printer
 * @param printerName Name of the printer
 * @returns Array of supported media sizes
 */
export async function getAvailableMediaSizes(
  printerName: string
): Promise<string[]> {
  try {
    const info = await getPrinterInfo(printerName);
    const mediaMatch = info.match(/PageSize\/Media Size: (.+)/);

    if (mediaMatch) {
      const sizes = mediaMatch[1].split(" ");
      return sizes.filter((s) => s && s !== "*");
    }

    return [];
  } catch (error) {
    throw new Error(
      `Failed to get media sizes: ${
        error instanceof Error ? error.message : String(error)
      }`
    );
  }
}

/**
 * Watch for paused printers and automatically resume them
 * Runs in a loop checking every second.
 * Works on all platforms: CUPS, Windows, and WSL.
 * @param options Options for the watcher
 * @returns Stop function to stop the watcher
 */
export function watchAndResumePrinters(options: {
  interval?: number;
  printerNames?: string[];
  onResume?: (printerName: string) => void;
  onError?: (error: Error) => void;
} = {}): () => void {
  const {
    interval = 1000,
    printerNames,
    onResume,
    onError,
  } = options;

  let isRunning = true;

  const check = async () => {
    if (!isRunning) return;

    try {
      let printersToCheck: Printer[];

      if (printerNames && printerNames.length > 0) {
        const allPrinters = await getAllPrinters();
        printersToCheck = allPrinters.filter(p => printerNames.includes(p.name));
      } else {
        printersToCheck = await getUSBPrinters();
      }

      for (const printer of printersToCheck) {
        const isEnabled = await isPrinterEnabled(printer.name);

        if (!isEnabled) {
          await enablePrinter(printer.name);
          if (onResume) {
            onResume(printer.name);
          }
        }
      }
    } catch (error) {
      if (onError) {
        onError(error instanceof Error ? error : new Error(String(error)));
      }
    }

    if (isRunning) {
      setTimeout(check, interval);
    }
  };

  check();

  return () => {
    isRunning = false;
  };
}
