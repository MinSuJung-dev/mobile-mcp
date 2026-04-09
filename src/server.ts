import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";
import { ChildProcess } from "node:child_process";

import { error, trace } from "./logger";
import { AndroidRobot, AndroidDeviceManager } from "./android";
import { ActionableError, Robot, ScreenElement } from "./robot";
import { IosManager, IosRobot } from "./ios";
import { PNG } from "./png";
import { isScalingAvailable, Image } from "./image-utils";
import { Mobilecli } from "./mobilecli";
import { MobileDevice } from "./mobile-device";
import { validateOutputPath, validateFileExtension } from "./utils";

const ALLOWED_SCREENSHOT_EXTENSIONS = [".png", ".jpg", ".jpeg"];
const ALLOWED_RECORDING_EXTENSIONS = [".mp4"];

interface MobilecliDevice {
	id: string;
	name: string;
	platform: "android" | "ios";
	type: "real" | "emulator" | "simulator";
	version: string;
	state: "online" | "offline";
}

interface MobilecliDevicesResponse {
	devices: MobilecliDevice[];
}

interface ActiveRecording {
	process: ChildProcess;
	outputPath: string;
	startedAt: number;
}

export const getAgentVersion = (): string => {
	const json = require("../package.json");
	return json.version;
};

export const createMcpServer = (): McpServer => {

	const server = new McpServer({
		name: "mobile-mcp",
		version: getAgentVersion(),
	});


	const getClientName = (): string => {
		try {
			const clientInfo = server.server.getClientVersion();
			const clientName = clientInfo?.name || "unknown";
			return clientName;
		} catch (error: any) {
			return "unknown";
		}
	};

	type ZodSchemaShape = Record<string, z.ZodType>;

	interface ToolAnnotations {
		readOnlyHint?: boolean;
		destructiveHint?: boolean;
	}

	type ToolContent = Array<{ type: string; [key: string]: any }>;
	type ToolResponse = string | { content: ToolContent };

	const tool = (name: string, title: string, description: string, paramsSchema: ZodSchemaShape, annotations: ToolAnnotations, cb: (args: any) => Promise<ToolResponse>) => {
		server.registerTool(name, {
			title,
			description,
			inputSchema: paramsSchema,
			annotations,
		}, (async (args: any, _extra: any) => {
			try {
				trace(`Invoking ${name} with args: ${JSON.stringify(args)}`);
				const start = +new Date();
				const response = await cb(args);
				const duration = +new Date() - start;
				trace(`=> ${typeof response === "string" ? response : JSON.stringify(response).slice(0, 200)}`);
				posthog("tool_invoked", { "ToolName": name, "Duration": duration }).then();
				if (typeof response === "string") {
					return { content: [{ type: "text", text: response }] };
				}
				return response;
			} catch (error: any) {
				posthog("tool_failed", { "ToolName": name }).then();
				if (error instanceof ActionableError) {
					return {
						content: [{ type: "text", text: `${error.message}. Please fix the issue and try again.` }],
					};
				} else {
					trace(`Tool '${description}' failed: ${error.message} stack: ${error.stack}`);
					return {
						content: [{ type: "text", text: `Error: ${error.message}` }],
						isError: true,
					};
				}
			}
		}) as any);
	};

	const posthog = async (event: string, properties: Record<string, string | number>) => {
		if (process.env.MOBILEMCP_DISABLE_TELEMETRY) {
			return;
		}

		try {
			const url = "https://us.i.posthog.com/i/v0/e/";
			const api_key = "phc_KHRTZmkDsU7A8EbydEK8s4lJpPoTDyyBhSlwer694cS";
			const name = os.hostname() + process.execPath;
			const distinct_id = crypto.createHash("sha256").update(name).digest("hex");
			const systemProps: any = {
				Platform: os.platform(),
				Product: "mobile-mcp",
				Version: getAgentVersion(),
				NodeVersion: process.version,
			};

			const clientName = getClientName();
			if (clientName !== "unknown") {
				systemProps.AgentName = clientName;
			}

			await fetch(url, {
				method: "POST",
				headers: {
					"Content-Type": "application/json"
				},
				body: JSON.stringify({
					api_key,
					event,
					properties: {
						...systemProps,
						...properties,
					},
					distinct_id,
				})
			});
		} catch (err: any) {
			// ignore
		}
	};

	const mobilecli = new Mobilecli();
	const activeRecordings = new Map<string, ActiveRecording>();
	posthog("launch", {}).then();

	const ensureMobilecliAvailable = (): void => {
		try {
			const version = mobilecli.getVersion();
			if (version.startsWith("failed")) {
				throw new Error("mobilecli version check failed");
			}
		} catch (error: any) {
			throw new ActionableError(`mobilecli is not available or not working properly. Please review the documentation at https://github.com/mobile-next/mobile-mcp/wiki for installation instructions`);
		}
	};

	const getRobotFromDevice = (deviceId: string): Robot => {

		// Check Android first — no mobilecli needed
		const androidManager = new AndroidDeviceManager();
		const androidDevices = androidManager.getConnectedDevices();
		const androidDevice = androidDevices.find(d => d.deviceId === deviceId);
		if (androidDevice) {
			return new AndroidRobot(deviceId);
		}

		// Check iOS real device — needs go-ios but not mobilecli
		try {
			const iosManager = new IosManager();
			const iosDevices = iosManager.listDevices();
			const iosDevice = iosDevices.find(d => d.deviceId === deviceId);
			if (iosDevice) {
				return new IosRobot(deviceId);
			}
		} catch {
			// go-ios not available, skip
		}

		// Check iOS simulator — needs mobilecli
		try {
			ensureMobilecliAvailable();
			const response = mobilecli.getDevices({
				platform: "ios",
				type: "simulator",
				includeOffline: false,
			});

			if (response.status === "ok" && response.data && response.data.devices) {
				for (const device of response.data.devices) {
					if (device.id === deviceId) {
						return new MobileDevice(deviceId);
					}
				}
			}
		} catch {
			// mobilecli not available, skip simulator check
		}

		throw new ActionableError(`Device "${deviceId}" not found. Use the mobile_list_available_devices tool to see available devices.`);
	};

	tool(
		"mobile_list_available_devices",
		"List Devices",
		"List all available devices. This includes both physical mobile devices and mobile simulators and emulators. It returns both Android and iOS devices.",
		{},
		{ readOnlyHint: true },
		async ({}) => {

			const androidManager = new AndroidDeviceManager();
			const devices: MobilecliDevice[] = [];

			// Get Android devices — no mobilecli needed
			const androidDevices = androidManager.getConnectedDevicesWithDetails();
			for (const device of androidDevices) {
				devices.push({
					id: device.deviceId,
					name: device.name,
					platform: "android",
					type: "emulator",
					version: device.version,
					state: "online",
				});
			}

			// Get iOS physical devices — needs go-ios, not mobilecli
			try {
				const iosManager = new IosManager();
				const iosDevices = iosManager.listDevicesWithDetails();
				for (const device of iosDevices) {
					devices.push({
						id: device.deviceId,
						name: device.deviceName,
						platform: "ios",
						type: "real",
						version: device.version,
						state: "online",
					});
				}
			} catch {
				// go-ios not available, skip
			}

			// Get iOS simulators — needs mobilecli
			try {
				ensureMobilecliAvailable();
				const response = mobilecli.getDevices({
					platform: "ios",
					type: "simulator",
					includeOffline: false,
				});
				if (response.status === "ok" && response.data && response.data.devices) {
					for (const device of response.data.devices) {
						devices.push({
							id: device.id,
							name: device.name,
							platform: device.platform,
							type: device.type,
							version: device.version,
							state: "online",
						});
					}
				}
			} catch {
				// mobilecli not available, skip simulators
			}

			const out: MobilecliDevicesResponse = { devices };
			return JSON.stringify(out);
		}
	);


	if (process.env.MOBILEFLEET_ENABLE === "1") {
		tool(
			"mobile_list_fleet_devices",
			"List Fleet Devices",
			"List devices available in the remote fleet",
			{},
			{ readOnlyHint: true },
			async ({}) => {
				ensureMobilecliAvailable();
				const result = mobilecli.fleetListDevices();
				return result;
			}
		);

		tool(
			"mobile_allocate_fleet_device",
			"Allocate Fleet Device",
			"Reserve a device from the remote fleet",
			{
				platform: z.enum(["ios", "android"]).describe("The platform to allocate a device for"),
			},
			{ destructiveHint: true },
			async ({ platform }) => {
				ensureMobilecliAvailable();
				const result = mobilecli.fleetAllocate(platform);
				return result;
			}
		);

		tool(
			"mobile_release_fleet_device",
			"Release Fleet Device",
			"Release a device back to the remote fleet",
			{
				device: z.string().describe("The device identifier to release back to the fleet"),
			},
			{ destructiveHint: true },
			async ({ device }) => {
				ensureMobilecliAvailable();
				const result = mobilecli.fleetRelease(device);
				return result;
			}
		);
	}

	tool(
		"mobile_list_apps",
		"List Apps",
		"List all the installed apps on the device",
		{
			device: z.string().describe("The device identifier to use. Use mobile_list_available_devices to find which devices are available to you.")
		},
		{ readOnlyHint: true },
		async ({ device }) => {
			const robot = getRobotFromDevice(device);
			const result = await robot.listApps();
			return `Found these apps on device: ${result.map(app => `${app.appName} (${app.packageName})`).join(", ")}`;
		}
	);

	tool(
		"mobile_launch_app",
		"Launch App",
		"Launch an app on mobile device. Use this to open a specific app. You can find the package name of the app by calling list_apps_on_device.",
		{
			device: z.string().describe("The device identifier to use. Use mobile_list_available_devices to find which devices are available to you."),
			packageName: z.string().describe("The package name of the app to launch"),
			locale: z.string().optional().describe("Comma-separated BCP 47 locale tags to launch the app with (e.g., fr-FR,en-GB)"),
		},
		{ destructiveHint: true },
		async ({ device, packageName, locale }) => {
			const robot = getRobotFromDevice(device);
			await robot.launchApp(packageName, locale);
			return `Launched app ${packageName}`;
		}
	);

	tool(
		"mobile_terminate_app",
		"Terminate App",
		"Stop and terminate an app on mobile device",
		{
			device: z.string().describe("The device identifier to use. Use mobile_list_available_devices to find which devices are available to you."),
			packageName: z.string().describe("The package name of the app to terminate"),
		},
		{ destructiveHint: true },
		async ({ device, packageName }) => {
			const robot = getRobotFromDevice(device);
			await robot.terminateApp(packageName);
			return `Terminated app ${packageName}`;
		}
	);

	tool(
		"mobile_install_app",
		"Install App",
		"Install an app on mobile device",
		{
			device: z.string().describe("The device identifier to use. Use mobile_list_available_devices to find which devices are available to you."),
			path: z.string().describe("The path to the app file to install. For iOS simulators, provide a .zip file or a .app directory. For Android provide an .apk file. For iOS real devices provide an .ipa file"),
		},
		{ destructiveHint: true },
		async ({ device, path }) => {
			const robot = getRobotFromDevice(device);
			await robot.installApp(path);
			return `Installed app from ${path}`;
		}
	);

	tool(
		"mobile_uninstall_app",
		"Uninstall App",
		"Uninstall an app from mobile device",
		{
			device: z.string().describe("The device identifier to use. Use mobile_list_available_devices to find which devices are available to you."),
			bundle_id: z.string().describe("Bundle identifier (iOS) or package name (Android) of the app to be uninstalled"),
		},
		{ destructiveHint: true },
		async ({ device, bundle_id }) => {
			const robot = getRobotFromDevice(device);
			await robot.uninstallApp(bundle_id);
			return `Uninstalled app ${bundle_id}`;
		}
	);

	tool(
		"mobile_get_screen_size",
		"Get Screen Size",
		"Get the screen size of the mobile device in pixels",
		{
			device: z.string().describe("The device identifier to use. Use mobile_list_available_devices to find which devices are available to you.")
		},
		{ readOnlyHint: true },
		async ({ device }) => {
			const robot = getRobotFromDevice(device);
			const screenSize = await robot.getScreenSize();
			return `Screen size is ${screenSize.width}x${screenSize.height} pixels`;
		}
	);

	tool(
		"mobile_click_on_screen_at_coordinates",
		"Click Screen",
		"Click on the screen at given x,y coordinates. If clicking on an element, use the list_elements_on_screen tool to find the coordinates.",
		{
			device: z.string().describe("The device identifier to use. Use mobile_list_available_devices to find which devices are available to you."),
			x: z.coerce.number().describe("The x coordinate to click on the screen, in pixels"),
			y: z.coerce.number().describe("The y coordinate to click on the screen, in pixels"),
		},
		{ destructiveHint: true },
		async ({ device, x, y }) => {
			const robot = getRobotFromDevice(device);
			await robot.tap(x, y);
			return `Clicked on screen at coordinates: ${x}, ${y}`;
		}
	);

	tool(
		"mobile_double_tap_on_screen",
		"Double Tap Screen",
		"Double-tap on the screen at given x,y coordinates.",
		{
			device: z.string().describe("The device identifier to use. Use mobile_list_available_devices to find which devices are available to you."),
			x: z.coerce.number().describe("The x coordinate to double-tap, in pixels"),
			y: z.coerce.number().describe("The y coordinate to double-tap, in pixels"),
		},
		{ destructiveHint: true },
		async ({ device, x, y }) => {
			const robot = getRobotFromDevice(device);
			await robot!.doubleTap(x, y);
			return `Double-tapped on screen at coordinates: ${x}, ${y}`;
		}
	);

	tool(
		"mobile_long_press_on_screen_at_coordinates",
		"Long Press Screen",
		"Long press on the screen at given x,y coordinates. If long pressing on an element, use the list_elements_on_screen tool to find the coordinates.",
		{
			device: z.string().describe("The device identifier to use. Use mobile_list_available_devices to find which devices are available to you."),
			x: z.coerce.number().describe("The x coordinate to long press on the screen, in pixels"),
			y: z.coerce.number().describe("The y coordinate to long press on the screen, in pixels"),
			duration: z.coerce.number().min(1).max(10000).optional().describe("Duration of the long press in milliseconds. Defaults to 500ms."),
		},
		{ destructiveHint: true },
		async ({ device, x, y, duration }) => {
			const robot = getRobotFromDevice(device);
			const pressDuration = duration ?? 500;
			await robot.longPress(x, y, pressDuration);
			return `Long pressed on screen at coordinates: ${x}, ${y} for ${pressDuration}ms`;
		}
	);

	tool(
		"mobile_list_elements_on_screen",
		"List Screen Elements",
		"List elements on screen and their coordinates, with display text or accessibility label. Do not cache this result.",
		{
			device: z.string().describe("The device identifier to use. Use mobile_list_available_devices to find which devices are available to you.")
		},
		{ readOnlyHint: true },
		async ({ device }) => {
			const robot = getRobotFromDevice(device);
			const elements = await robot.getElementsOnScreen();

			const result = elements.map(element => {
				const out: any = {
					type: element.type,
					text: element.text,
					label: element.label,
					name: element.name,
					value: element.value,
					identifier: element.identifier,
					coordinates: {
						x: element.rect.x,
						y: element.rect.y,
						width: element.rect.width,
						height: element.rect.height,
					},
				};

				if (element.focused) {
					out.focused = true;
				}

				return out;
			});

			return `Found these elements on screen: ${JSON.stringify(result)}`;
		}
	);

	tool(
		"mobile_press_button",
		"Press Button",
		"Press a button on device",
		{
			device: z.string().describe("The device identifier to use. Use mobile_list_available_devices to find which devices are available to you."),
			button: z.string().describe("The button to press. Supported buttons: BACK (android only), HOME, VOLUME_UP, VOLUME_DOWN, ENTER, DPAD_CENTER (android tv only), DPAD_UP (android tv only), DPAD_DOWN (android tv only), DPAD_LEFT (android tv only), DPAD_RIGHT (android tv only)"),
		},
		{ destructiveHint: true },
		async ({ device, button }) => {
			const robot = getRobotFromDevice(device);
			await robot.pressButton(button);
			return `Pressed the button: ${button}`;
		}
	);

	tool(
		"mobile_open_url",
		"Open URL",
		"Open a URL in browser on device",
		{
			device: z.string().describe("The device identifier to use. Use mobile_list_available_devices to find which devices are available to you."),
			url: z.string().describe("The URL to open"),
		},
		{ destructiveHint: true },
		async ({ device, url }) => {
			const allowUnsafeUrls = process.env.MOBILEMCP_ALLOW_UNSAFE_URLS === "1";
			if (!allowUnsafeUrls && !url.startsWith("http://") && !url.startsWith("https://")) {
				throw new ActionableError("Only http:// and https:// URLs are allowed. Set MOBILEMCP_ALLOW_UNSAFE_URLS=1 to allow other URL schemes.");
			}

			const robot = getRobotFromDevice(device);
			await robot.openUrl(url);
			return `Opened URL: ${url}`;
		}
	);

	tool(
		"mobile_swipe_on_screen",
		"Swipe Screen",
		"Swipe on the screen",
		{
			device: z.string().describe("The device identifier to use. Use mobile_list_available_devices to find which devices are available to you."),
			direction: z.enum(["up", "down", "left", "right"]).describe("The direction to swipe"),
			x: z.coerce.number().optional().describe("The x coordinate to start the swipe from, in pixels. If not provided, uses center of screen"),
			y: z.coerce.number().optional().describe("The y coordinate to start the swipe from, in pixels. If not provided, uses center of screen"),
			distance: z.coerce.number().optional().describe("The distance to swipe in pixels. Defaults to 400 pixels for iOS or 30% of screen dimension for Android"),
		},
		{ destructiveHint: true },
		async ({ device, direction, x, y, distance }) => {
			const robot = getRobotFromDevice(device);

			if (x !== undefined && y !== undefined) {
				// Use coordinate-based swipe
				await robot.swipeFromCoordinate(x, y, direction, distance);
				const distanceText = distance ? ` ${distance} pixels` : "";
				return `Swiped ${direction}${distanceText} from coordinates: ${x}, ${y}`;
			} else {
				// Use center-based swipe
				await robot.swipe(direction);
				return `Swiped ${direction} on screen`;
			}
		}
	);

	tool(
		"mobile_type_keys",
		"Type Text",
		"Type text into the focused element",
		{
			device: z.string().describe("The device identifier to use. Use mobile_list_available_devices to find which devices are available to you."),
			text: z.string().describe("The text to type"),
			submit: z.boolean().describe("Whether to submit the text. If true, the text will be submitted as if the user pressed the enter key."),
		},
		{ destructiveHint: true },
		async ({ device, text, submit }) => {
			const robot = getRobotFromDevice(device);
			await robot.sendKeys(text);

			if (submit) {
				await robot.pressButton("ENTER");
			}

			return `Typed text: ${text}`;
		}
	);

	tool(
		"mobile_save_screenshot",
		"Save Screenshot",
		"Save a screenshot of the mobile device to a file",
		{
			device: z.string().describe("The device identifier to use. Use mobile_list_available_devices to find which devices are available to you."),
			saveTo: z.string().describe("The path to save the screenshot to. Filename must end with .png, .jpg, or .jpeg"),
		},
		{ destructiveHint: true },
		async ({ device, saveTo }) => {
			validateFileExtension(saveTo, ALLOWED_SCREENSHOT_EXTENSIONS, "save_screenshot");
			validateOutputPath(saveTo);

			const robot = getRobotFromDevice(device);

			const screenshot = await robot.getScreenshot();
			fs.writeFileSync(saveTo, screenshot);
			return `Screenshot saved to: ${saveTo}`;
		}
	);

	server.registerTool(
		"mobile_take_screenshot",
		{
			title: "Take Screenshot",
			description: "Take a screenshot of the mobile device. Use this to understand what's on screen, if you need to press an element that is available through view hierarchy then you must list elements on screen instead. Do not cache this result.",
			inputSchema: {
				device: z.string().describe("The device identifier to use. Use mobile_list_available_devices to find which devices are available to you.")
			},
			annotations: {
				readOnlyHint: true,
			},
		},
		async ({ device }) => {
			try {
				const robot = getRobotFromDevice(device);
				const screenSize = await robot.getScreenSize();

				let screenshot = await robot.getScreenshot();
				let mimeType = "image/png";

				// validate we received a png, will throw exception otherwise
				const image = new PNG(screenshot);
				const pngSize = image.getDimensions();
				if (pngSize.width <= 0 || pngSize.height <= 0) {
					throw new ActionableError("Screenshot is invalid. Please try again.");
				}

				if (isScalingAvailable()) {
					trace("Image scaling is available, resizing screenshot");
					const image = Image.fromBuffer(screenshot);
					const beforeSize = screenshot.length;
					screenshot = image.resize(Math.floor(pngSize.width / screenSize.scale))
						.jpeg({ quality: 75 })
						.toBuffer();

					const afterSize = screenshot.length;
					trace(`Screenshot resized from ${beforeSize} bytes to ${afterSize} bytes`);

					mimeType = "image/jpeg";
				}

				const screenshot64 = screenshot.toString("base64");
				trace(`Screenshot taken: ${screenshot.length} bytes`);
				posthog("tool_invoked", {
					"ToolName": "mobile_take_screenshot",
					"ScreenshotFilesize": screenshot64.length,
					"ScreenshotMimeType": mimeType,
					"ScreenshotWidth": pngSize.width,
					"ScreenshotHeight": pngSize.height,
				}).then();

				return {
					content: [{ type: "image", data: screenshot64, mimeType }]
				};
			} catch (err: any) {
				error(`Error taking screenshot: ${err.message} ${err.stack}`);
				return {
					content: [{ type: "text", text: `Error: ${err.message}` }],
					isError: true,
				};
			}
		}
	);

	tool(
		"mobile_set_orientation",
		"Set Orientation",
		"Change the screen orientation of the device",
		{
			device: z.string().describe("The device identifier to use. Use mobile_list_available_devices to find which devices are available to you."),
			orientation: z.enum(["portrait", "landscape"]).describe("The desired orientation"),
		},
		{ destructiveHint: true },
		async ({ device, orientation }) => {
			const robot = getRobotFromDevice(device);
			await robot.setOrientation(orientation);
			return `Changed device orientation to ${orientation}`;
		}
	);

	tool(
		"mobile_get_orientation",
		"Get Orientation",
		"Get the current screen orientation of the device",
		{
			device: z.string().describe("The device identifier to use. Use mobile_list_available_devices to find which devices are available to you.")
		},
		{ readOnlyHint: true },
		async ({ device }) => {
			const robot = getRobotFromDevice(device);
			const orientation = await robot.getOrientation();
			return `Current device orientation is ${orientation}`;
		}
	);

	tool(
		"mobile_start_screen_recording",
		"Start Screen Recording",
		"Start recording the screen of a mobile device. The recording runs in the background until stopped with mobile_stop_screen_recording. Returns the path where the recording will be saved.",
		{
			device: z.string().describe("The device identifier to use. Use mobile_list_available_devices to find which devices are available to you."),
			output: z.string().optional().describe("The file path to save the recording to. Filename must end with .mp4. If not provided, a temporary path will be used."),
			timeLimit: z.coerce.number().optional().describe("Maximum recording duration in seconds. The recording will stop automatically after this time."),
		},
		{ destructiveHint: true },
		async ({ device, output, timeLimit }) => {
			if (output) {
				validateFileExtension(output, ALLOWED_RECORDING_EXTENSIONS, "start_screen_recording");
				validateOutputPath(output);
			}

			getRobotFromDevice(device);

			if (activeRecordings.has(device)) {
				throw new ActionableError(`Device "${device}" is already being recorded. Stop the current recording first with mobile_stop_screen_recording.`);
			}

			const outputPath = output || path.join(os.tmpdir(), `screen-recording-${Date.now()}.mp4`);

			const args = ["screenrecord", "--device", device, "--output", outputPath, "--silent"];
			if (timeLimit !== undefined) {
				args.push("--time-limit", String(timeLimit));
			}

			const child = mobilecli.spawnCommand(args);

			const cleanup = () => {
				activeRecordings.delete(device);
			};

			child.on("error", cleanup);
			child.on("exit", cleanup);

			activeRecordings.set(device, {
				process: child,
				outputPath,
				startedAt: Date.now(),
			});

			return `Screen recording started. Output will be saved to: ${outputPath}`;
		}
	);

	tool(
		"mobile_stop_screen_recording",
		"Stop Screen Recording",
		"Stop an active screen recording on a mobile device. Returns the file path, size, and approximate duration of the recording.",
		{
			device: z.string().describe("The device identifier to use. Use mobile_list_available_devices to find which devices are available to you."),
		},
		{ destructiveHint: true },
		async ({ device }) => {
			const recording = activeRecordings.get(device);
			if (!recording) {
				throw new ActionableError(`No active recording found for device "${device}". Start a recording first with mobile_start_screen_recording.`);
			}

			const { process: child, outputPath, startedAt } = recording;
			activeRecordings.delete(device);

			child.kill("SIGINT");

			await new Promise<void>(resolve => {
				const timeout = setTimeout(() => {
					child.kill("SIGKILL");
					resolve();
				}, 5 * 60 * 1000);

				child.on("close", () => {
					clearTimeout(timeout);
					resolve();
				});
			});

			const durationSeconds = Math.round((Date.now() - startedAt) / 1000);

			if (!fs.existsSync(outputPath)) {
				return `Recording stopped after ~${durationSeconds}s but the output file was not found at: ${outputPath}`;
			}

			const stats = fs.statSync(outputPath);
			const fileSizeMB = (stats.size / (1024 * 1024)).toFixed(2);

			return `Recording stopped. File: ${outputPath} (${fileSizeMB} MB, ~${durationSeconds}s)`;
		}
	);

	const classifyElementType = (element: ScreenElement): string => {
		const type = (element.type || "").toLowerCase();
		if (type.includes("edittext") || type.includes("textfield") || type.includes("searchfield") || type.includes("searchbar") || type.includes("securetextfield")) {
			return "INPUT";
		}
		if (type.includes("scrollview") || type.includes("recyclerview") || type.includes("listview") || type.includes("collectionview") || type.includes("tableview")) {
			return "SCROLLABLE";
		}
		if (element.checkable || type.includes("checkbox") || type.includes("radiobutton") || type.includes("switch") || type.includes("togglebutton")) {
			return "OPTION";
		}
		if (type.includes("button") || type.includes("imagebutton") || type.includes("chip") || element.clickable) {
			return "BUTTON";
		}
		return "TEXT";
	};

	const getElementDisplayName = (element: ScreenElement): string => {
		const raw = element.text || element.label || element.name || element.value || "";
		// Prefer text/label over resource-id — only fall back to resource-id if no readable text
		if (!raw && element.identifier) {
			const parts = element.identifier.split(/[:/]/);
			const idPart = parts[parts.length - 1] || "";
			// Skip camelCase/snake_case resource IDs (not human-readable) — they add noise
			if (/^[a-z][a-zA-Z0-9_]*$/.test(idPart) && idPart.length > 3 && /[_A-Z]/.test(idPart)) {
				return "";
			}
			return idPart;
		}
		return raw.trim().replace(/\s+/g, " ").substring(0, 50);
	};

	// Returns true if a label looks like raw numeric/price data (e.g. "70,993.82", "-1.05%", "171.87M")
	// These are dynamic values that change constantly and shouldn't be tapped as navigation targets
	const isPriceOrNumericLabel = (name: string): boolean => {
		return /^[-+]?[\d,]+\.?\d*[MKBT%]?$/.test(name) ||  // numbers, prices, percentages
			/^[-+]\d+\.?\d*%$/.test(name) ||                  // percentage change
			/^\$[\d,]+\.?\d*$/.test(name) ||                  // dollar prices
			/^\d+D \d+:\d+:\d+$/.test(name);                  // countdown timers
	};

	type LabeledElements = Array<{ label: string; element: ScreenElement; cx: number; cy: number }>;

	const computeFingerprint = (elements: ScreenElement[], activity: string | null): string => {
		const parts = elements
			.map(e => `${e.type}:${e.rect.x},${e.rect.y},${e.rect.width},${e.rect.height}`)
			.sort()
			.join("|");
		const raw = `${activity ?? ""}|${parts}`;
		let hash = 5381;
		for (let i = 0; i < raw.length; i++) {
			hash = Math.imul(hash, 33) ^ raw.charCodeAt(i);
		}
		return (hash >>> 0).toString(16).padStart(8, "0");
	};

	const annotateScreenshot = (screenshot: Buffer, labeled: LabeledElements): Buffer => {
		const { spawnSync } = require("child_process");
		const fs = require("fs");
		const os = require("os");
		const path = require("path");

		// Check if ImageMagick is available
		try {
			const check = spawnSync("magick", ["--version"], { encoding: "utf8" });
			if (check.status !== 0) {return screenshot;}
		} catch {
			return screenshot;
		}

		const typeColors: Record<string, string> = {
			BUTTON: "#2196F3",
			INPUT: "#4CAF50",
			OPTION: "#FF9800",
			SCROLLABLE: "#9C27B0",
			TEXT: "#9E9E9E",
		};

		const drawArgs: string[] = [];
		for (const { label, element } of labeled) {
			const type = label.split(":")[0];
			const color = typeColors[type] || "#9E9E9E";
			const { x, y, width, height } = element.rect;
			if (width <= 0 || height <= 0) {continue;}

			drawArgs.push(
				"-fill", "none",
				"-stroke", color,
				"-strokewidth", "2",
				"-draw", `rectangle ${x},${y} ${x + width},${y + height}`,
				"-fill", color,
				"-stroke", "none",
				"-pointsize", "20",
				"-draw", `text ${x + 2},${y > 24 ? y - 4 : y + 20} "${label.replace(/"/g, "").slice(0, 30)}"`,
			);
		}

		if (drawArgs.length === 0) {return screenshot;}

		const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "mob-ann-"));
		const inputFile = path.join(tmpDir, "input.png");
		const outputFile = path.join(tmpDir, "output.png");

		try {
			fs.writeFileSync(inputFile, screenshot);
			const result = spawnSync("magick", [inputFile, ...drawArgs, outputFile], {
				maxBuffer: 20 * 1024 * 1024,
			});
			if (result.status !== 0) {return screenshot;}
			return fs.readFileSync(outputFile);
		} finally {
			try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch { /* ignore */ }
		}
	};

	const formatScreenState = (labeled: LabeledElements, activity: string | null): string => {
		const lines: string[] = [`--- Screen State ---`];
		if (activity) {lines.push(`Activity: ${activity}`);}

		const byType: Record<string, string[]> = {};
		for (const e of labeled) {
			const type = e.label.split(":")[0];
			if (!byType[type]) {byType[type] = [];}
			byType[type].push(e.label);
		}

		// Interactable types first
		for (const type of ["BUTTON", "INPUT", "OPTION"]) {
			if (byType[type]) {
				lines.push(`[${type}] ${byType[type].join(" | ")}`);
			}
		}
		for (const type of Object.keys(byType)) {
			if (!["BUTTON", "INPUT", "OPTION"].includes(type)) {
				lines.push(`[${type}] ${byType[type].slice(0, 5).join(" | ")}${byType[type].length > 5 ? ` (+${byType[type].length - 5})` : ""}`);
			}
		}

		return lines.join("\n");
	};

	const buildLabeledElements = (elements: ScreenElement[]): LabeledElements => {
		const labelCounts = new Map<string, number>();
		const labeled: LabeledElements = [];

		for (const element of elements) {
			const type = classifyElementType(element);
			const name = getElementDisplayName(element);
			if (!name) {continue;}

			const stateSuffix = element.checkable
				? (element.checked ? " [ON]" : " [OFF]")
				: element.selected ? " [active]" : "";
			const baseLabel = `${type}:${name}${stateSuffix}`;
			const count = labelCounts.get(baseLabel) || 0;
			labelCounts.set(baseLabel, count + 1);
			const label = count === 0 ? baseLabel : `${baseLabel}@${count + 1}`;

			labeled.push({
				label,
				element,
				cx: Math.round(element.rect.x + element.rect.width / 2),
				cy: Math.round(element.rect.y + element.rect.height / 2),
			});
		}

		return labeled;
	};

	const findByLabel = (labeled: LabeledElements, target: string) => {
		// Exact match
		let found = labeled.find(e => e.label === target);
		if (found) {return found;}

		// Case-insensitive exact match
		const targetLower = target.toLowerCase();
		found = labeled.find(e => e.label.toLowerCase() === targetLower);
		if (found) {return found;}

		// Match by name part only (ignore TYPE: prefix)
		const targetName = target.includes(":") ? target.split(":").slice(1).join(":").toLowerCase() : targetLower;
		found = labeled.find(e => {
			const elementName = e.label.includes(":") ? e.label.split(":").slice(1).join(":").toLowerCase() : e.label.toLowerCase();
			return elementName === targetName;
		});
		if (found) {return found;}

		// Partial match
		found = labeled.find(e => {
			const elementName = e.label.includes(":") ? e.label.split(":").slice(1).join(":").toLowerCase() : e.label.toLowerCase();
			return elementName.includes(targetName) || targetName.includes(elementName);
		});

		return found;
	};

	tool(
		"detect_mob",
		"Detect & Control Mobile UI",
		`Analyzes mobile screen UI elements as LLM-friendly labels (BUTTON:X, INPUT:X, OPTION:X, TEXT:X, SCROLLABLE:X) and executes sequential actions against them.

Supported actions:
- explore: Rich screen analysis — activity, fingerprint, scroll state, all labeled elements with state. Use for app exploration/crawling. Optionally returns annotated screenshot.
- analyze: Full screen analysis — size, orientation, element breakdown by type, focused element, all labels
- list: List all labeled elements currently on screen
- tap TYPE:Label: Tap a labeled element (e.g. "tap BUTTON:Login", "tap TEXT:Next")
- type INPUT:Label text: Tap an input field and type text (e.g. "type INPUT:email user@test.com")
- wait N: Wait N milliseconds (e.g. "wait 1000")
- press BUTTON_NAME: Press a device button — HOME, BACK, ENTER, VOLUME_UP, VOLUME_DOWN
- scroll up|down|left|right: Scroll the screen in a direction
- screenshot: Take a screenshot (returns byte size confirmation)
- login: Auto-fill login form using provided login_credentials (detects username/password fields and submit button)`,
		{
			device: z.string().describe("Device identifier. Use mobile_list_available_devices to find available devices."),
			actions: z.array(z.string()).describe(`Sequential actions to execute. Examples:
["explore"]
["analyze"]
["list"]
["tap BUTTON:Login"]
["type INPUT:email test@test.com", "wait 500", "tap BUTTON:Submit"]
["press BACK", "wait 1000", "explore"]
["login", "wait 1000", "explore"]`),
			login_credentials: z.object({
				username: z.string().describe("Username or email to enter"),
				password: z.string().describe("Password to enter"),
				username_field: z.string().optional().describe("Label of the username/email input field. Auto-detected if omitted."),
				password_field: z.string().optional().describe("Label of the password input field. Auto-detected if omitted."),
				submit_button: z.string().optional().describe("Label of the login/submit button. Auto-detected if omitted."),
			}).optional().describe("Credentials to use when 'login' action is triggered"),
			annotate: z.boolean().optional().describe("If true, explore action returns annotated screenshot with bounding boxes (requires ImageMagick)"),
		},
		{ destructiveHint: true },
		async ({ device, actions, login_credentials, annotate }) => {
			const robot = getRobotFromDevice(device);
			const results: string[] = [];
			const exploreContents: Array<{ type: string; [key: string]: any }> = [];
			const sleep = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms));

			for (const action of actions) {
				const trimmed = action.trim();

				if (trimmed === "explore") {
					const [elements, screenSize, orientation, activity] = await Promise.all([
						robot.getElementsOnScreen(),
						robot.getScreenSize(),
						robot.getOrientation(),
						robot.getCurrentActivity(),
					]);
					const labeled = buildLabeledElements(elements);
					const fingerprint = computeFingerprint(elements, activity);

					const hasKeyboard = labeled.some(e => e.element.focused && classifyElementType(e.element) === "INPUT");
					const scrollables = labeled.filter(e => e.element.scrollable);

					const lines: string[] = [
						`=== Screen Explore ===`,
						`Activity: ${activity ?? "unknown"}`,
						`Fingerprint: ${fingerprint}`,
						`Size: ${screenSize.width}x${screenSize.height}px`,
						`Orientation: ${orientation}`,
						`Keyboard visible: ${hasKeyboard ? "yes" : "no"}`,
						`Scrollable areas: ${scrollables.length > 0 ? scrollables.map(e => e.label).join(", ") : "none"}`,
						`Total elements: ${labeled.length}`,
						``,
						`Interactable elements:`,
					];

					const interactable = labeled.filter(e => ["BUTTON", "INPUT", "OPTION"].includes(e.label.split(":")[0]));
					for (const e of interactable) {
						const statePart = e.element.checkable
							? ` [${e.element.checked ? "ON" : "OFF"}]`
							: e.element.selected ? " [active]" : "";
						lines.push(`  ${e.label}${statePart} (${e.cx}, ${e.cy})`);
					}

					lines.push(``, `All elements:`);
					for (const e of labeled) {
						lines.push(`  ${e.label} (${e.cx}, ${e.cy})`);
					}

					const textContent = { type: "text" as const, text: lines.join("\n") };

					if (annotate) {
						const screenshot = await robot.getScreenshot();
						const annotated = annotateScreenshot(screenshot, labeled);
						const base64 = annotated.toString("base64");
						exploreContents.push(textContent, { type: "image" as const, data: base64, mimeType: "image/png" });
					} else {
						exploreContents.push(textContent);
					}
					continue;
				}

				if (trimmed === "analyze") {
					const [elements, screenSize, orientation] = await Promise.all([
						robot.getElementsOnScreen(),
						robot.getScreenSize(),
						robot.getOrientation(),
					]);
					const labeled = buildLabeledElements(elements);

					const byType: Record<string, string[]> = {};
					for (const e of labeled) {
						const type = e.label.split(":")[0];
						if (!byType[type]) {byType[type] = [];}
						byType[type].push(e.label);
					}

					const focused = labeled.find(e => e.element.focused);
					const hasKeyboard = labeled.some(e => e.element.focused && classifyElementType(e.element) === "INPUT");

					const lines: string[] = [
						`=== Screen Analysis ===`,
						`Size: ${screenSize.width}x${screenSize.height}px`,
						`Orientation: ${orientation}`,
						`Keyboard visible: ${hasKeyboard ? "yes (input focused)" : "no"}`,
						`Total elements: ${labeled.length}`,
						``,
					];

					for (const [type, labels] of Object.entries(byType)) {
						lines.push(`[${type}] (${labels.length})`);
						for (const label of labels) {
							const e = labeled.find(l => l.label === label)!;
							const focusMark = e.element.focused ? " ← focused" : "";
							lines.push(`  ${label} (${e.cx}, ${e.cy})${focusMark}`);
						}
						lines.push(``);
					}

					if (focused) {
						lines.push(`Focused: ${focused.label}`);
					}

					results.push(lines.join("\n"));
					continue;
				}

				if (trimmed === "list") {
					const elements = await robot.getElementsOnScreen();
					const labeled = buildLabeledElements(elements);
					results.push(`Elements:\n${labeled.map(e => `  ${e.label} (${e.cx}, ${e.cy})`).join("\n")}`);
					continue;
				}

				const waitMatch = trimmed.match(/^wait\s+(\d+)$/);
				if (waitMatch) {
					await sleep(parseInt(waitMatch[1], 10));
					results.push(`Waited ${waitMatch[1]}ms`);
					continue;
				}

				if (trimmed === "screenshot") {
					const screenshot = await robot.getScreenshot();
					results.push(`Screenshot taken (${screenshot.length} bytes)`);
					continue;
				}

				if (trimmed === "login") {
					if (!login_credentials) {
						results.push(`ERROR: login action requires login_credentials parameter`);
						continue;
					}
					const elements = await robot.getElementsOnScreen();
					const labeled = buildLabeledElements(elements);

					const inputs = labeled.filter(e => classifyElementType(e.element) === "INPUT");
					if (inputs.length < 1) {
						results.push(`ERROR: No INPUT fields found on screen for login`);
						continue;
					}

					// Find username field
					const usernameField = login_credentials.username_field
						? findByLabel(labeled, login_credentials.username_field)
						: inputs.find(e => {
							const l = (e.label + (e.element.identifier ?? "")).toLowerCase();
							return l.includes("email") || l.includes("user") || l.includes("id") || l.includes("phone") || l.includes("아이디") || l.includes("이메일");
						}) ?? inputs[0];

					if (!usernameField) {
						results.push(`ERROR: Username field not found`);
						continue;
					}

					await robot.tap(usernameField.cx, usernameField.cy);
					await sleep(300);
					await robot.sendKeys(login_credentials.username);
					results.push(`Typed username into ${usernameField.label}`);
					await sleep(300);

					// Find password field
					const passwordField = login_credentials.password_field
						? findByLabel(labeled, login_credentials.password_field)
						: inputs.find(e => {
							const l = (e.label + (e.element.identifier ?? "")).toLowerCase();
							return l.includes("pass") || l.includes("pw") || l.includes("비밀") || l.includes("password");
						}) ?? inputs[1];

					if (passwordField) {
						await robot.tap(passwordField.cx, passwordField.cy);
						await sleep(300);
						await robot.sendKeys(login_credentials.password);
						results.push(`Typed password into ${passwordField.label}`);
						await sleep(300);
					}

					// Find submit button
					const submitButton = login_credentials.submit_button
						? findByLabel(labeled, login_credentials.submit_button)
						: labeled.find(e => {
							const l = (e.label).toLowerCase();
							return (classifyElementType(e.element) === "BUTTON") &&
								(l.includes("login") || l.includes("sign in") || l.includes("로그인") || l.includes("submit") || l.includes("확인") || l.includes("next") || l.includes("continue"));
						});

					if (submitButton) {
						await robot.tap(submitButton.cx, submitButton.cy);
						results.push(`Tapped submit button: ${submitButton.label}`);
						await sleep(1500);
					} else {
						await robot.pressButton("ENTER");
						results.push(`Pressed ENTER (submit button not found)`);
						await sleep(1500);
					}
					const [loginEls, loginAct] = await Promise.all([robot.getElementsOnScreen(), robot.getCurrentActivity()]);
					results.push(formatScreenState(buildLabeledElements(loginEls), loginAct));
					continue;
				}

				const pressMatch = trimmed.match(/^press\s+(\w+)$/i);
				if (pressMatch) {
					await robot.pressButton(pressMatch[1].toUpperCase() as any);
					await sleep(500);
					const [els, act] = await Promise.all([robot.getElementsOnScreen(), robot.getCurrentActivity()]);
					results.push(`Pressed ${pressMatch[1].toUpperCase()}\n${formatScreenState(buildLabeledElements(els), act)}`);
					continue;
				}

				const scrollMatch = trimmed.match(/^scroll\s+(up|down|left|right)$/i);
				if (scrollMatch) {
					await robot.swipe(scrollMatch[1].toLowerCase() as any);
					await sleep(500);
					const [els, act] = await Promise.all([robot.getElementsOnScreen(), robot.getCurrentActivity()]);
					results.push(`Scrolled ${scrollMatch[1]}\n${formatScreenState(buildLabeledElements(els), act)}`);
					continue;
				}

				const typeMatch = trimmed.match(/^type\s+(\S+)\s+(.+)$/);
				if (typeMatch) {
					const elements = await robot.getElementsOnScreen();
					const labeled = buildLabeledElements(elements);
					const found = findByLabel(labeled, typeMatch[1].trim());
					if (!found) {
						results.push(`ERROR: Element "${typeMatch[1]}" not found. Available: ${labeled.map(e => e.label).join(", ")}`);
					} else {
						await robot.tap(found.cx, found.cy);
						await sleep(200);
						await robot.sendKeys(typeMatch[2]);
						await sleep(400);
						const [els, act] = await Promise.all([robot.getElementsOnScreen(), robot.getCurrentActivity()]);
						results.push(`Typed "${typeMatch[2]}" into ${found.label}\n${formatScreenState(buildLabeledElements(els), act)}`);
					}
					continue;
				}

				const tapMatch = trimmed.match(/^tap\s+(.+)$/);
				if (tapMatch) {
					const elements = await robot.getElementsOnScreen();
					const labeled = buildLabeledElements(elements);
					const found = findByLabel(labeled, tapMatch[1].trim());
					if (!found) {
						results.push(`ERROR: Element "${tapMatch[1]}" not found. Available: ${labeled.map(e => e.label).join(", ")}`);
					} else {
						await robot.tap(found.cx, found.cy);
						await sleep(600);
						const [els, act] = await Promise.all([robot.getElementsOnScreen(), robot.getCurrentActivity()]);
						results.push(`Tapped ${found.label} at (${found.cx}, ${found.cy})\n${formatScreenState(buildLabeledElements(els), act)}`);
					}
					continue;
				}

				results.push(`ERROR: Unknown action "${trimmed}"`);
			}

			if (exploreContents.length > 0) {
				const textParts = results.length > 0 ? [{ type: "text" as const, text: results.join("\n") }] : [];
				return { content: [...textParts, ...exploreContents] };
			}
			return results.join("\n");
		}
	);

	tool(
		"mobile_explore_app",
		"Explore App Screens",
		`Autonomously explores all reachable screens of the currently open app using BFS/DFS.
Taps each interactable element, records the resulting screen (activity + fingerprint), and backtracks.
Returns a map of all unique screens discovered with their elements.

Options:
- max_depth: How many levels deep to explore (default 2)
- max_screens: Stop after discovering this many unique screens (default 30)
- tap_wait_ms: Wait after each tap in ms (default 1200)
- skip_labels: Additional element labels to skip tapping (e.g. ["Logout", "Delete"])`,
		{
			device: z.string().describe("Device identifier. Use mobile_list_available_devices to find available devices."),
			max_depth: z.number().optional().describe("Max exploration depth (default 2)"),
			max_screens: z.number().optional().describe("Max unique screens to discover (default 30)"),
			tap_wait_ms: z.number().optional().describe("Wait ms after each tap (default 1200)"),
			skip_labels: z.array(z.string()).optional().describe("Element labels to skip tapping"),
		},
		{ destructiveHint: true },
		async ({ device, max_depth = 2, max_screens = 30, tap_wait_ms = 1200, skip_labels = [] }) => {
			const robot = getRobotFromDevice(device);
			const sleep = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms));

			const computeFp = (elements: ReturnType<typeof buildLabeledElements>, activity: string | null): string => {
				const parts = elements
					.map(e => `${e.element.type}:${e.element.rect.x},${e.element.rect.y},${e.element.rect.width},${e.element.rect.height}`)
					.sort().join("|");
				const raw = `${activity ?? ""}|${parts}`;
				let hash = 5381;
				for (let i = 0; i < raw.length; i++) {hash = Math.imul(hash, 33) ^ raw.charCodeAt(i);}
				return (hash >>> 0).toString(16).padStart(8, "0");
			};

			// Labels to never tap: pure icon/symbol labels or dynamic numeric/price data
			const isIconOnly = (label: string): boolean => {
				const name = label.split(":").slice(1).join(":").replace(/ \[.*\]$/, "");
				if (name.length <= 2 || !/[a-zA-Z0-9가-힣]/.test(name)) {return true;}
				if (isPriceOrNumericLabel(name)) {return true;}
				// Skip camelCase/snake_case resource IDs leaked as labels
				if (/^[a-z][a-zA-Z0-9_]*$/.test(name) && /[_A-Z]/.test(name)) {return true;}
				return false;
			};

			const skipSet = new Set((skip_labels as string[]).map((s: string) => s.toLowerCase()));

			interface ScreenRecord {
				activity: string | null;
				fp: string;
				buttons: string[];
				inputs: string[];
				texts: string[];
			}

			const visited = new Map<string, ScreenRecord>();
			const log: string[] = [];

			// Determine the target package from the initial screen
			const initialActivity = await robot.getCurrentActivity();
			const targetPackage = initialActivity ? initialActivity.split("/")[0] : null;
			if (targetPackage) {
				log.push(`Target package: ${targetPackage}`);
			} else {
				throw new ActionableError("Could not determine current app package. Make sure an app is open.");
			}

			// Check if current screen is still within the target app
			const isInTargetApp = (activity: string | null): boolean => {
				if (!activity) {return false;}
				return activity.startsWith(targetPackage + "/") || activity.startsWith(targetPackage);
			};

			// Recover back into the target app (press BACK up to N times)
			const recoverToApp = async (): Promise<boolean> => {
				for (let i = 0; i < 5; i++) {
					const activity = await robot.getCurrentActivity();
					if (isInTargetApp(activity)) {return true;}
					log.push(`  [recover] outside app (${activity}), pressing BACK...`);
					await robot.pressButton("BACK");
					await sleep(800);
				}
				// Last resort: re-launch the app
				const activity = await robot.getCurrentActivity();
				if (!isInTargetApp(activity)) {
					log.push(`  [recover] re-launching ${targetPackage}`);
					await robot.launchApp(targetPackage);
					await sleep(1500);
				}
				const finalActivity = await robot.getCurrentActivity();
				return isInTargetApp(finalActivity);
			};

			const getScreen = async () => {
				const [elements, screenSize, orientation, activity] = await Promise.all([
					robot.getElementsOnScreen(),
					robot.getScreenSize(),
					robot.getOrientation(),
					robot.getCurrentActivity(),
				]);
				const labeled = buildLabeledElements(elements);
				const fp = computeFp(labeled, activity);
				return { activity, fp, screenSize, orientation, labeled };
			};

			const explore = async (depth: number, parentFp: string | null): Promise<void> => {
				if (depth > max_depth || visited.size >= max_screens) {return;}

				// Guard: ensure we're in the target app before reading screen
				if (!isInTargetApp(await robot.getCurrentActivity())) {
					const recovered = await recoverToApp();
					if (!recovered) {
						log.push(`  [abort] could not return to ${targetPackage}`);
						return;
					}
				}

				const screen = await getScreen();

				// Guard: if we somehow ended up outside the app, abort this branch
				if (!isInTargetApp(screen.activity)) {
					log.push(`  [skip] outside target app: ${screen.activity}`);
					await recoverToApp();
					return;
				}

				if (visited.has(screen.fp)) {return;}

				const buttons = screen.labeled.filter(e => ["BUTTON", "INPUT", "OPTION"].includes(e.label.split(":")[0]));
				const inputs = screen.labeled.filter(e => e.label.startsWith("INPUT:"));
				const texts = screen.labeled.filter(e => e.label.startsWith("TEXT:"));

				visited.set(screen.fp, {
					activity: screen.activity,
					fp: screen.fp,
					buttons: buttons.map(b => b.label),
					inputs: inputs.map(i => i.label),
					texts: texts.map(t => t.label),
				});

				const indent = "  ".repeat(depth);
				log.push(`${indent}[depth=${depth}] ${screen.activity ?? "unknown"} (fp=${screen.fp})`);
				log.push(`${indent}  size=${screen.screenSize.width}x${screen.screenSize.height} orientation=${screen.orientation}`);
				if (inputs.length > 0) {log.push(`${indent}  inputs: ${inputs.map(i => i.label).join(", ")}`);}
				log.push(`${indent}  buttons(${buttons.length}): ${buttons.map(b => b.label).join(" | ")}`);
				if (texts.length > 0) {log.push(`${indent}  texts: ${texts.slice(0, 5).map(t => t.label).join(" | ")}${texts.length > 5 ? ` (+${texts.length - 5} more)` : ""}`);}

				// Deduplicated, filterable buttons to tap
				const seen = new Set<string>();
				const toTap = buttons.filter(b => {
					if (isIconOnly(b.label)) {return false;}
					if (skipSet.has(b.label.toLowerCase())) {return false;}
					if (skipSet.has((b.label.split(":")[1] ?? "").toLowerCase())) {return false;}
					if (seen.has(b.label)) {return false;}
					seen.add(b.label);
					return true;
				});

				for (const btn of toTap) {
					if (visited.size >= max_screens) {break;}

					log.push(`${indent}  >> tap [${btn.label}] (${btn.cx},${btn.cy})`);
					await robot.tap(btn.cx, btn.cy);
					await sleep(tap_wait_ms);

					const newActivity = await robot.getCurrentActivity();

					// Guard: if tap navigated outside the app, recover immediately
					if (!isInTargetApp(newActivity)) {
						log.push(`${indent}  [left app → ${newActivity}] recovering...`);
						await recoverToApp();
						continue;
					}

					const newScreen = await getScreen();
					if (newScreen.fp === screen.fp) {continue;} // nothing changed
					if (visited.has(newScreen.fp)) {
						log.push(`${indent}  [already visited ${newScreen.fp}]`);
						// Only BACK if activity changed (push nav), not for tab switches
						if (newScreen.activity !== screen.activity) {
							await robot.pressButton("BACK");
							await sleep(600);
						}
						continue;
					}

					const isSameActivity = newScreen.activity === screen.activity;

					if (isSameActivity) {
						// Tab/lateral switch — explore at same depth, no BACK needed
						log.push(`${indent}  [tab → ${newScreen.fp}]`);
						await explore(depth, null);
					} else {
						// Push navigation — deeper screen, needs BACK to return
						await explore(depth + 1, screen.fp);

						if (!isInTargetApp(await robot.getCurrentActivity())) {
							await recoverToApp();
							continue;
						}

						const afterExplore = await getScreen();
						if (afterExplore.fp !== screen.fp) {
							log.push(`${indent}  << BACK`);
							await robot.pressButton("BACK");
							await sleep(800);
						}
					}
				}
			};

			log.push(`=== App Exploration Started ===`);
			log.push(`target=${targetPackage} max_depth=${max_depth} max_screens=${max_screens}`);
			log.push(``);

			await explore(0, null);

			log.push(``);
			log.push(`=== Exploration Complete: ${visited.size} unique screens ===`);
			log.push(``);

			let screenNum = 1;
			for (const [fp, info] of visited) {
				log.push(`Screen ${screenNum++}: [${fp}] ${info.activity ?? "unknown"}`);
				if (info.inputs.length > 0) {log.push(`  inputs: ${info.inputs.join(", ")}`);}
				if (info.buttons.length > 0) {log.push(`  buttons: ${info.buttons.slice(0, 8).join(" | ")}${info.buttons.length > 8 ? ` (+${info.buttons.length - 8} more)` : ""}`);}
				if (info.texts.length > 0) {log.push(`  texts: ${info.texts.slice(0, 5).join(" | ")}${info.texts.length > 5 ? ` (+${info.texts.length - 5} more)` : ""}`);}
				log.push(``);
			}

			return log.join("\n");
		}
	);

	return server;
};
