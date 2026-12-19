import {describe, expect, it, vi} from "vitest";
import {Zcl} from "zigbee-herdsman";
import {findByDevice} from "../src/index";
import type {Fz, KeyValueAny, Tz} from "../src/lib/types";
import {mockDevice} from "./utils";

describe("Schneider Electric S520567", () => {
    const convertReport = async (data: KeyValueAny, type: "attributeReport" | "readResponse" = "attributeReport") => {
        const device = mockDevice({
            modelID: "NHPB/SHUTTER/1",
            manufacturerName: "Schneider Electric",
            endpoints: [
                {ID: 5, inputClusters: ["closuresWindowCovering"]},
                {ID: 21, inputClusters: ["genOnOff"]},
            ],
        });
        const definition = await findByDevice(device);
        const converter = definition.fromZigbee?.find(
            (c) => c.cluster === "closuresWindowCovering" && c.type.includes(type) && c.options !== undefined,
        );
        if (converter === undefined) throw new Error("no closuresWindowCovering position converter on the definition");

        const msg = {
            data,
            endpoint: device.getEndpoint(5),
            device,
            meta: null,
            groupID: null,
            type,
            cluster: "closuresWindowCovering",
            linkquality: 255,
        } as unknown as Fz.Message<"closuresWindowCovering", undefined, "attributeReport" | "readResponse">;

        const meta = {state: {}, device, deviceExposesChanged: () => {}} as unknown as Fz.Meta;
        const payload = await converter.convert(definition, msg, () => {}, {}, meta);
        if (payload === undefined) throw new Error("converter published nothing");

        const exposes = typeof definition.exposes === "function" ? definition.exposes(device, {}) : definition.exposes;

        return {exposes, payload};
    };

    const convertLiftReport = (currentPositionLiftPercentage: number) => convertReport({currentPositionLiftPercentage});

    it("reports state alongside position for a lift percentage report", async () => {
        expect((await convertLiftReport(50)).payload).toStrictEqual({position: 50, state: "OPEN"});
        expect((await convertLiftReport(0)).payload).toStrictEqual({position: 0, state: "CLOSE"});
        expect((await convertLiftReport(100)).payload).toStrictEqual({position: 100, state: "OPEN"});
    });

    it("reports state on a read response as well as an attribute report", async () => {
        const {payload} = await convertReport({currentPositionLiftPercentage: 30}, "readResponse");
        expect(payload).toStrictEqual({position: 30, state: "OPEN"});
    });

    it("does not derive state from a tilt report", async () => {
        const {payload} = await convertReport({currentPositionTiltPercentage: 100});
        expect(payload).toStrictEqual({tilt: 100});
    });
});

describe("Schneider Electric WV704R0A0902", () => {
    it("still configures reporting when a bind fails with TABLE_FULL", async () => {
        const device = mockDevice({
            modelID: "iTRV",
            manufacturerName: "Schneider Electric",
            endpoints: [{ID: 1, inputClusters: ["genBasic", "genPowerCfg", "hvacThermostat", "hvacUserInterfaceCfg", "haDiagnostic"]}],
        });
        const definition = await findByDevice(device);
        const endpoint = device.getEndpoint(1);
        const coordinatorEndpoint = mockDevice({modelID: "coordinator", endpoints: [{ID: 1}]}).getEndpoint(1);
        const bind = vi
            .spyOn(endpoint, "bind")
            .mockImplementation((cluster) =>
                cluster === "genPowerCfg" ? Promise.reject(new Error("Bind failed (Status 'TABLE_FULL')")) : Promise.resolve(),
            );

        await definition.configure?.(device, coordinatorEndpoint, definition);

        expect(bind.mock.calls.map((c) => c[0])).toStrictEqual(["hvacThermostat", "genPowerCfg"]);
        const reported = vi
            .mocked(endpoint.configureReporting)
            .mock.calls.flatMap(([cluster, items]) => items.map((i) => `${cluster}.${i.attribute}`));
        expect(reported).toStrictEqual(
            expect.arrayContaining([
                "hvacThermostat.localTemp",
                "hvacThermostat.occupiedHeatingSetpoint",
                "hvacThermostat.pIHeatingDemand",
                "hvacUserInterfaceCfg.keypadLockout",
            ]),
        );
    });
});

// A Wiser thermostat as Zigbee2MQTT sees it: started, with its messages passed through all matching converters
const mockWiserThermostat = async (modelID: "EH-ZB-RTS" | "EH-ZB-VACT" | "EH-ZB-HACT", ieeeAddr: string) => {
    const device = mockDevice(
        {modelID, manufacturerName: "Schneider Electric", ieeeAddr, endpoints: [{ID: 11, inputClusters: ["hvacThermostat"]}]},
        "EndDevice",
    );
    const definition = await findByDevice(device);
    const endpoint = device.getEndpoint(11);
    await definition.onEvent?.({type: "start", data: {device, state: {}, options: {}, deviceExposesChanged: () => {}}});
    const state: KeyValueAny = {};
    const receive = async (cluster: string, type: string, data: KeyValueAny) => {
        const update: KeyValueAny = {};
        for (const converter of definition.fromZigbee.filter((c) => c.cluster === cluster && [c.type].flat().includes(type))) {
            const msg = {data, endpoint, device, type, cluster, meta: {}};
            const publish = (payload: KeyValueAny) => Object.assign(update, payload);
            Object.assign(update, await converter.convert(definition, msg as never, publish, {}, {state, device} as never));
        }
        Object.assign(state, update);
        await new Promise(setImmediate);
        return update;
    };
    const set = async (key: string, value: unknown) => {
        const converter = definition.toZigbee.find((c) => c.key?.includes(key));
        const result = await converter?.convertSet?.(endpoint, key, value, {
            state,
            device,
            mapped: definition,
            options: {},
            message: {[key]: value},
        } as never);
        Object.assign(state, (result as {state?: KeyValueAny} | undefined)?.state);
    };
    // A read by the thermostat, true when the definition answers it
    const read = (attributes: number[], manufacturerCode?: number) =>
        device.customReadResponse?.(
            Zcl.Frame.create(
                Zcl.FrameType.GLOBAL,
                Zcl.Direction.CLIENT_TO_SERVER,
                true,
                manufacturerCode,
                1,
                "read",
                "hvacThermostat",
                attributes.map((attrId) => ({attrId})),
                {},
            ),
            endpoint,
        );
    const configure = async () => {
        const coordinator = mockDevice({modelID: "coordinator", ieeeAddr: "0x00124b00000000c0", endpoints: [{ID: 1}, {ID: 11}]}, "Coordinator");
        await definition.configure?.(device, coordinator.getEndpoint(1), definition);
        return coordinator;
    };
    return {device, definition, endpoint, state, receive, set, read, configure};
};

describe("Schneider Electric EER51000", () => {
    it("answers the thermostat's setpoint and mode reads from the cache", async () => {
        const device = mockDevice({
            modelID: "EH-ZB-RTS",
            manufacturerName: "Schneider Electric",
            endpoints: [{ID: 11, inputClusters: ["hvacThermostat"]}],
        });
        const definition = await findByDevice(device);
        const endpoint = device.getEndpoint(11);
        endpoint.saveClusterAttributeKeyValue("hvacThermostat", {occupiedHeatingSetpoint: 1500});
        await definition.onEvent?.({type: "start", data: {device, state: {}, options: {}, deviceExposesChanged: () => {}}});
        await definition.toZigbee.find((c) => c.key?.includes("zone_mode"))?.convertSet?.(endpoint, "zone_mode", "schedule", {} as Tz.Meta);
        const readResponse = vi.spyOn(endpoint, "readResponse").mockResolvedValue(undefined);
        const read = (attrId: number) =>
            device.customReadResponse?.(
                Zcl.Frame.create(Zcl.FrameType.GLOBAL, Zcl.Direction.CLIENT_TO_SERVER, true, undefined, 1, "read", "hvacThermostat", [{attrId}], {}),
                endpoint,
            );

        // Simulate the reads made when increasing/decreasing the temperature
        expect(read(0x0012)).toBe(true);
        expect(read(0xe010)).toBe(true);
        expect(readResponse.mock.calls).toStrictEqual([
            ["hvacThermostat", 1, {occupiedHeatingSetpoint: 1500}, {srcEndpoint: 11, manufacturerCode: undefined}],
            ["hvacThermostat", 1, {[0xe010]: {value: 2, type: Zcl.DataType.ENUM8}}, {srcEndpoint: 11, manufacturerCode: undefined}],
        ]);
        // Other attributes are left to zigbee-herdsman.
        expect(read(0x0000)).toBe(false);
    });

    it("converts the temperature, battery voltage and a setpoint chosen on the thermostat", async () => {
        const rts = await mockWiserThermostat("EH-ZB-RTS", "0x00124b0000005101");
        const readResponse = vi.spyOn(rts.endpoint, "readResponse").mockResolvedValue(undefined);

        expect(await rts.receive("msTemperatureMeasurement", "attributeReport", {measuredValue: 2143})).toStrictEqual({local_temperature: 21.43});
        // Three AAA cells in series: 3.0 V empty, 4.2 V full
        expect(await rts.receive("genPowerCfg", "attributeReport", {batteryVoltage: 36})).toStrictEqual({battery: 50, voltage: 3600});

        // Turning the dial sends the new setpoint as a command, and the display then reads it back
        const dial = {operatingmode: 0, zonemode: 1, setpoint: 2150, reserved: 0xff};
        expect(await rts.receive("hvacThermostat", "commandWiserSmartSetSetpoint", dial)).toStrictEqual({occupied_heating_setpoint: 21.5});
        expect(rts.read([0x0012])).toBe(true);
        expect(readResponse.mock.calls).toStrictEqual([
            ["hvacThermostat", 1, {occupiedHeatingSetpoint: 2150}, {srcEndpoint: 11, manufacturerCode: undefined}],
        ]);
    });

    it("serves a setpoint set from the coordinator in the half degrees the display shows", async () => {
        const rts = await mockWiserThermostat("EH-ZB-RTS", "0x00124b0000005102");
        const readResponse = vi.spyOn(rts.endpoint, "readResponse").mockResolvedValue(undefined);

        await rts.set("occupied_heating_setpoint", 19.5);
        expect(rts.state).toStrictEqual({occupied_heating_setpoint: 19.5});
        await rts.set("occupied_heating_setpoint", 21.3);
        // Nothing is sent to the sleeping thermostat, it reads the setpoint when its display wakes up
        expect(rts.endpoint.command).not.toHaveBeenCalled();
        expect(rts.endpoint.write).not.toHaveBeenCalled();
        expect(rts.read([0x0012])).toBe(true);
        expect(readResponse.mock.calls.map((call) => call[2])).toStrictEqual([{occupiedHeatingSetpoint: 2150}]);
    });

    it("binds to coordinator endpoint 11 and answers the reads made after pairing with defaults", async () => {
        const rts = await mockWiserThermostat("EH-ZB-RTS", "0x00124b0000005103");
        const readResponse = vi.spyOn(rts.endpoint, "readResponse").mockResolvedValue(undefined);
        // Nothing is cached before the thermostat is configured: zigbee-herdsman answers instead
        expect(rts.read([0x0012])).toBe(false);

        const coordinator = await rts.configure();
        const binds = [
            "genBasic",
            "genPowerCfg",
            "genIdentify",
            "genAlarms",
            "genOta",
            "hvacThermostat",
            "hvacUserInterfaceCfg",
            "msTemperatureMeasurement",
        ];
        expect(vi.mocked(rts.endpoint.bind).mock.calls.map((call) => call[0])).toStrictEqual(binds);
        for (const call of vi.mocked(rts.endpoint.bind).mock.calls) expect(call[1]).toBe(coordinator.getEndpoint(11));
        expect(vi.mocked(rts.endpoint.configureReporting).mock.calls).toStrictEqual([
            ["msTemperatureMeasurement", [{attribute: "measuredValue", minimumReportInterval: 60, maximumReportInterval: 600, reportableChange: 50}]],
        ]);
        expect(rts.endpoint.read).toHaveBeenCalledWith("genPowerCfg", ["batteryVoltage"]);

        // Setpoint, its limits and the system mode in one frame, then the zone mode with the manufacturer code
        expect(rts.read([0x0012, 0x0015, 0x0016, 0x001c])).toBe(true);
        expect(rts.read([0xe010], Zcl.ManufacturerCode.SCHNEIDER_ELECTRIC)).toBe(true);
        expect(readResponse.mock.calls).toStrictEqual([
            [
                "hvacThermostat",
                1,
                {occupiedHeatingSetpoint: 2000, minHeatSetpointLimit: 700, maxHeatSetpointLimit: 3000, systemMode: 4},
                {srcEndpoint: 11, manufacturerCode: undefined},
            ],
            [
                "hvacThermostat",
                1,
                {[0xe010]: {value: 1, type: Zcl.DataType.ENUM8}},
                {srcEndpoint: 11, manufacturerCode: Zcl.ManufacturerCode.SCHNEIDER_ELECTRIC},
            ],
        ]);
        // A frame with an attribute that is not served is not answered in part
        expect(rts.read([0x0012, 0x0000])).toBe(false);
        expect(readResponse).toHaveBeenCalledTimes(2);
    });

    it("only answers thermostat reads, and a response that cannot be delivered is not an error", async () => {
        const rts = await mockWiserThermostat("EH-ZB-RTS", "0x00124b0000005104");
        await rts.configure();
        const readResponse = vi.spyOn(rts.endpoint, "readResponse").mockRejectedValue(new Error("MAC_TRANSACTION_EXPIRED"));

        const basicRead = Zcl.Frame.create(
            Zcl.FrameType.GLOBAL,
            Zcl.Direction.CLIENT_TO_SERVER,
            true,
            undefined,
            1,
            "read",
            "genBasic",
            [{attrId: 0}],
            {},
        );
        expect(rts.device.customReadResponse?.(basicRead, rts.endpoint)).toBe(false);
        expect(readResponse).not.toHaveBeenCalled();

        // The thermostat fell asleep before the answer went out
        expect(rts.read([0x0012])).toBe(true);
        await new Promise(setImmediate);
        expect(readResponse).toHaveBeenCalledTimes(1);
    });

    it("answers reads once started", async () => {
        const device = mockDevice({
            modelID: "EH-ZB-RTS",
            manufacturerName: "Schneider Electric",
            ieeeAddr: "0x00124b0000005105",
            endpoints: [{ID: 11}],
        });
        const definition = await findByDevice(device);
        await definition.onEvent?.({type: "stop", data: {ieeeAddr: device.ieeeAddr}});
        expect(device.customReadResponse).toBeUndefined();
        await definition.onEvent?.({type: "start", data: {device, state: {}, options: {}, deviceExposesChanged: () => {}}});
        expect(device.customReadResponse).toBeDefined();
    });
});

describe("Schneider Electric EER53000", () => {
    it("sends setpoint and offset changes when the valve reports and answers its reads with them", async () => {
        const device = mockDevice({
            modelID: "EH-ZB-VACT",
            manufacturerName: "Schneider Electric",
            endpoints: [{ID: 11, inputClusters: ["hvacThermostat"]}],
        });
        const definition = await findByDevice(device);
        const endpoint = device.getEndpoint(11);
        await definition.onEvent?.({type: "start", data: {device, state: {}, options: {}, deviceExposesChanged: () => {}}});
        const command = vi.spyOn(endpoint, "command").mockResolvedValue(undefined);
        const write = vi.spyOn(endpoint, "write").mockResolvedValue(undefined);
        const readResponse = vi.spyOn(endpoint, "readResponse").mockResolvedValue(undefined);
        const set = (key: string, value: unknown) =>
            definition.toZigbee.find((c) => c.key?.includes(key))?.convertSet?.(endpoint, key, value, {} as Tz.Meta);
        const report = async () => {
            const msg = {data: {localTemp: 1900}, endpoint, device, type: "attributeReport", cluster: "hvacThermostat"};
            const converter = definition.fromZigbee.find((c) => c.cluster === "hvacThermostat" && c.type.includes("attributeReport"));
            await converter?.convert(definition, msg as never, () => {}, {}, {state: {}, device} as never);
            await new Promise(setImmediate);
        };
        const read = (attrId: number) =>
            device.customReadResponse?.(
                Zcl.Frame.create(Zcl.FrameType.GLOBAL, Zcl.Direction.CLIENT_TO_SERVER, true, undefined, 1, "read", "hvacThermostat", [{attrId}], {}),
                endpoint,
            );

        await set("occupied_heating_setpoint", 21.5);
        await set("zone_mode", "schedule");
        await set("local_temperature_calibration", -0.7);
        await set("keypad_lockout", "lock1");
        await set("calibrate_valve", "calibrate");
        await set("open_window_detection", false);
        // Nothing is sent while the valve sleeps
        expect(command).not.toHaveBeenCalled();
        expect(write).not.toHaveBeenCalled();

        // The valve reports, so it listens: everything is sent once, with the last setpoint
        await report();
        await report();
        expect(command.mock.calls.map((call) => call.slice(0, 3))).toStrictEqual([
            ["hvacThermostat", "wiserSmartSetSetpoint", {operatingmode: 0, zonemode: 2, setpoint: 2150, reserved: 0xff}],
            ["hvacThermostat", "wiserSmartCalibrateValve", {}],
        ]);
        expect(write.mock.calls.map((call) => call[1])).toStrictEqual([
            {localTemperatureCalibration: -7},
            {keypadLockout: 1},
            {57363: {value: 0, type: Zcl.DataType.UINT8}, 57364: {value: 600, type: Zcl.DataType.UINT16}},
        ]);

        // Simulate the reads made after a button press
        expect(read(0x0012)).toBe(true);
        expect(read(0xe010)).toBe(true);
        expect(readResponse.mock.calls).toStrictEqual([
            ["hvacThermostat", 1, {occupiedHeatingSetpoint: 2150}, {srcEndpoint: 11, manufacturerCode: undefined}],
            ["hvacThermostat", 1, {[0xe010]: {value: 2, type: Zcl.DataType.ENUM8}}, {srcEndpoint: 11, manufacturerCode: undefined}],
        ]);
    });

    it("converts the valve's reports, which carry its manufacturer attributes without the manufacturer code", async () => {
        const vact = await mockWiserThermostat("EH-ZB-VACT", "0x00124b0000005301");

        const report = {localTemp: 1950, occupiedHeatingSetpoint: 2000, 57360: 2, 57362: 1, 57392: 43, 57393: 1};
        expect(await vact.receive("hvacThermostat", "attributeReport", report)).toStrictEqual({
            local_temperature: 19.5,
            occupied_heating_setpoint: 20,
            zone_mode: "schedule",
            window_open: true,
            pi_heating_demand: 43,
            valve_calibration_status: "successful",
            calibrate_valve: "idle",
        });
        // Above 100 % the valve position is a calibration code
        expect(await vact.receive("hvacThermostat", "attributeReport", {57392: 255})).toStrictEqual({});
        expect(await vact.receive("hvacThermostat", "attributeReport", {57393: 3})).toStrictEqual({
            valve_calibration_status: "failed_e1",
            calibrate_valve: "idle",
        });
        // Two AA cells in series: 2.5 V empty, 3.0 V full
        expect(await vact.receive("genPowerCfg", "attributeReport", {batteryVoltage: 28})).toStrictEqual({battery: 60, voltage: 2800});
        expect(await vact.receive("hvacUserInterfaceCfg", "attributeReport", {keypadLockout: 1})).toStrictEqual({keypad_lockout: "lock1"});
    });

    it("takes over a setpoint chosen on the valve without sending it back", async () => {
        const vact = await mockWiserThermostat("EH-ZB-VACT", "0x00124b0000005302");

        const dial = {operatingmode: 0, zonemode: 1, setpoint: 2200, reserved: 0xff};
        expect(await vact.receive("hvacThermostat", "commandWiserSmartSetSetpoint", dial)).toStrictEqual({occupied_heating_setpoint: 22});
        expect(vact.endpoint.getClusterAttributeValue("hvacThermostat", "occupiedHeatingSetpoint")).toBe(2200);
        await vact.receive("hvacThermostat", "attributeReport", {localTemp: 2100});
        expect(vact.endpoint.command).not.toHaveBeenCalled();
    });

    it("binds to coordinator endpoint 11 and has the valve report temperature, setpoint, battery and lock", async () => {
        const vact = await mockWiserThermostat("EH-ZB-VACT", "0x00124b0000005303");

        const coordinator = await vact.configure();
        expect(vi.mocked(vact.endpoint.bind).mock.calls.map((call) => call[0])).toStrictEqual(["genBasic", "genPowerCfg", "hvacThermostat"]);
        for (const call of vi.mocked(vact.endpoint.bind).mock.calls) expect(call[1]).toBe(coordinator.getEndpoint(11));
        expect(vi.mocked(vact.endpoint.configureReporting).mock.calls).toStrictEqual([
            ["genPowerCfg", [{attribute: "batteryVoltage", minimumReportInterval: 3600, maximumReportInterval: 65000, reportableChange: 0}]],
            ["hvacThermostat", [{attribute: "localTemp", minimumReportInterval: 0, maximumReportInterval: 3600, reportableChange: 10}]],
            ["hvacThermostat", [{attribute: "occupiedHeatingSetpoint", minimumReportInterval: 0, maximumReportInterval: 3600, reportableChange: 10}]],
            ["hvacUserInterfaceCfg", [{attribute: "keypadLockout", minimumReportInterval: 60, maximumReportInterval: 3600, reportableChange: 1}]],
        ]);
    });

    it("sends what is asked for only: no calibration for idle, and open window detection with the controller's threshold", async () => {
        const vact = await mockWiserThermostat("EH-ZB-VACT", "0x00124b0000005304");

        await vact.set("calibrate_valve", "idle");
        await vact.set("open_window_detection", true);
        expect(vact.state).toStrictEqual({calibrate_valve: "idle", open_window_detection: true});
        await vact.receive("hvacThermostat", "attributeReport", {localTemp: 2100});
        expect(vact.endpoint.command).not.toHaveBeenCalled();
        expect(vi.mocked(vact.endpoint.write).mock.calls).toStrictEqual([
            [
                "hvacThermostat",
                {57363: {value: 4, type: Zcl.DataType.UINT8}, 57364: {value: 600, type: Zcl.DataType.UINT16}},
                {manufacturerCode: Zcl.ManufacturerCode.SCHNEIDER_ELECTRIC},
            ],
        ]);
    });

    it("still sends the rest of the queue when the valve does not take one of the messages", async () => {
        const vact = await mockWiserThermostat("EH-ZB-VACT", "0x00124b0000005305");
        vi.mocked(vact.endpoint.command).mockRejectedValue(new Error("MAC_TRANSACTION_EXPIRED"));

        await vact.set("occupied_heating_setpoint", 19);
        await vact.set("keypad_lockout", "lock1");
        await vact.receive("hvacThermostat", "attributeReport", {localTemp: 2100});
        expect(vact.endpoint.command).toHaveBeenCalledTimes(1);
        expect(vi.mocked(vact.endpoint.write).mock.calls.map((call) => call.slice(0, 2))).toStrictEqual([
            ["hvacUserInterfaceCfg", {keypadLockout: 1}],
        ]);
    });

    it("answers reads once started", async () => {
        const device = mockDevice({
            modelID: "EH-ZB-VACT",
            manufacturerName: "Schneider Electric",
            ieeeAddr: "0x00124b0000005306",
            endpoints: [{ID: 11}],
        });
        const definition = await findByDevice(device);
        await definition.onEvent?.({type: "stop", data: {ieeeAddr: device.ieeeAddr}});
        expect(device.customReadResponse).toBeUndefined();
        await definition.onEvent?.({type: "start", data: {device, state: {}, options: {}, deviceExposesChanged: () => {}}});
        expect(device.customReadResponse).toBeDefined();
    });

    it("lets a setpoint chosen on the valve replace one that is still queued", async () => {
        const vact = await mockWiserThermostat("EH-ZB-VACT", "0x00124b0000005308");

        await vact.set("occupied_heating_setpoint", 19);
        const dial = {operatingmode: 0, zonemode: 1, setpoint: 2200, reserved: 0xff};
        await vact.receive("hvacThermostat", "commandWiserSmartSetSetpoint", dial);
        // The valve's periodic report of the setpoint it now has, then an ordinary one
        vact.endpoint.saveClusterAttributeKeyValue("hvacThermostat", {occupiedHeatingSetpoint: 2200});
        await vact.receive("hvacThermostat", "attributeReport", {occupiedHeatingSetpoint: 2200});
        await vact.receive("hvacThermostat", "attributeReport", {localTemp: 2100});
        expect(vi.mocked(vact.endpoint.command).mock.calls.map((call) => call[2])).toStrictEqual([
            {operatingmode: 0, zonemode: 1, setpoint: 2200, reserved: 0xff},
        ]);
        expect(vact.endpoint.getClusterAttributeValue("hvacThermostat", "occupiedHeatingSetpoint")).toBe(2200);
        expect(vact.state.occupied_heating_setpoint).toBe(22);
    });

    it("answers a read by the valve with the queued setpoint after the valve reported its previous one", async () => {
        const vact = await mockWiserThermostat("EH-ZB-VACT", "0x00124b0000005309");
        vi.mocked(vact.endpoint.command).mockRejectedValue(new Error("MAC_TRANSACTION_EXPIRED"));
        vact.endpoint.saveClusterAttributeKeyValue("hvacThermostat", {occupiedHeatingSetpoint: 2000});
        await vact.set("occupied_heating_setpoint", 19);
        vact.endpoint.saveClusterAttributeKeyValue("hvacThermostat", {occupiedHeatingSetpoint: 2000});
        await vact.receive("hvacThermostat", "attributeReport", {occupiedHeatingSetpoint: 2000});
        const readResponse = vi.spyOn(vact.endpoint, "readResponse").mockResolvedValue(undefined);
        expect(vact.read([0x0012])).toBe(true);
        expect(readResponse.mock.calls.map((call) => call[2])).toStrictEqual([{occupiedHeatingSetpoint: 1900}]);
    });

    it("keeps the queued setpoint when the valve reports its previous one just after another report", async () => {
        const vact = await mockWiserThermostat("EH-ZB-VACT", "0x00124b000000530a");
        vact.endpoint.saveClusterAttributeKeyValue("hvacThermostat", {occupiedHeatingSetpoint: 2000});
        await vact.set("occupied_heating_setpoint", 19);
        await vact.receive("hvacThermostat", "attributeReport", {57392: 40});
        vact.endpoint.saveClusterAttributeKeyValue("hvacThermostat", {occupiedHeatingSetpoint: 2000});
        await vact.receive("hvacThermostat", "attributeReport", {occupiedHeatingSetpoint: 2000});
        expect(vact.endpoint.getClusterAttributeValue("hvacThermostat", "occupiedHeatingSetpoint")).toBe(1900);
        expect(vact.state.occupied_heating_setpoint).toBe(19);
    });

    it("sends the setpoint again until the valve reports it, and takes over what the valve reports after that", async () => {
        const vact = await mockWiserThermostat("EH-ZB-VACT", "0x00124b000000530b");
        vi.mocked(vact.endpoint.command).mockRejectedValueOnce(new Error("MAC_TRANSACTION_EXPIRED"));
        vact.endpoint.saveClusterAttributeKeyValue("hvacThermostat", {occupiedHeatingSetpoint: 2000});
        await vact.set("occupied_heating_setpoint", 19);
        await vact.receive("hvacThermostat", "attributeReport", {localTemp: 2100});
        vact.endpoint.saveClusterAttributeKeyValue("hvacThermostat", {occupiedHeatingSetpoint: 2000});
        await vact.receive("hvacThermostat", "attributeReport", {occupiedHeatingSetpoint: 2000});
        expect(vi.mocked(vact.endpoint.command).mock.calls.map((call) => (call[2] as KeyValueAny).setpoint)).toStrictEqual([1900, 1900]);
        expect(vact.state.occupied_heating_setpoint).toBe(19);
        // Once the valve reports the setpoint it was sent, nothing more goes out
        vact.endpoint.saveClusterAttributeKeyValue("hvacThermostat", {occupiedHeatingSetpoint: 1900});
        await vact.receive("hvacThermostat", "attributeReport", {occupiedHeatingSetpoint: 1900});
        vact.endpoint.saveClusterAttributeKeyValue("hvacThermostat", {occupiedHeatingSetpoint: 2200});
        await vact.receive("hvacThermostat", "attributeReport", {occupiedHeatingSetpoint: 2200});
        expect(vact.endpoint.command).toHaveBeenCalledTimes(2);
        expect(vact.endpoint.getClusterAttributeValue("hvacThermostat", "occupiedHeatingSetpoint")).toBe(2200);
        expect(vact.state.occupied_heating_setpoint).toBe(22);
    });

    it("sends the queued setpoint when the valve reports its previous one first", async () => {
        const device = mockDevice({
            modelID: "EH-ZB-VACT",
            manufacturerName: "Schneider Electric",
            ieeeAddr: "0x00124b0000005307",
            endpoints: [{ID: 11, inputClusters: ["hvacThermostat"]}],
        });
        const definition = await findByDevice(device);
        const endpoint = device.getEndpoint(11);
        const command = vi.spyOn(endpoint, "command").mockResolvedValue(undefined);
        const published: KeyValueAny[] = [];
        const report = async (occupiedHeatingSetpoint: number) => {
            // zigbee-herdsman saves a reported attribute before the converters run
            endpoint.saveClusterAttributeKeyValue("hvacThermostat", {occupiedHeatingSetpoint});
            const msg = {data: {occupiedHeatingSetpoint}, endpoint, device, type: "attributeReport", cluster: "hvacThermostat"};
            const converter = definition.fromZigbee.find((c) => c.cluster === "hvacThermostat" && c.type.includes("attributeReport"));
            await converter?.convert(definition, msg as never, (payload) => published.push(payload), {}, {state: {}, device} as never);
            await new Promise(setImmediate);
        };

        await report(2050);
        await definition.toZigbee
            .find((c) => c.key?.includes("occupied_heating_setpoint"))
            ?.convertSet?.(endpoint, "occupied_heating_setpoint", 20, {} as Tz.Meta);
        // The valve's periodic report still has the setpoint from before the change
        await report(2050);
        expect(command.mock.calls.map((call) => call[2])).toStrictEqual([{operatingmode: 0, zonemode: 1, setpoint: 2000, reserved: 0xff}]);
        expect(endpoint.getClusterAttributeValue("hvacThermostat", "occupiedHeatingSetpoint")).toBe(2000);
        expect(published.map((payload) => payload.occupied_heating_setpoint)).toStrictEqual([20.5, 20]);

        // Once the valve has reported the setpoint it was sent, a different one it reports later is taken as is
        await report(2000);
        await report(2200);
        expect(command).toHaveBeenCalledTimes(1);
        expect(endpoint.getClusterAttributeValue("hvacThermostat", "occupiedHeatingSetpoint")).toBe(2200);
        expect(published.at(-1)?.occupied_heating_setpoint).toBe(22);
    });
});

describe("Schneider Electric EER50000", () => {
    it("converts the relay's configuration and pilot wire mode reports", async () => {
        const hact = await mockWiserThermostat("EH-ZB-HACT", "0x00124b0000005001");

        const report = {localTemp: 2000, wiserSmartZoneMode: 3, wiserSmartHactConfig: 130, wiserSmartCurrentFilPiloteMode: 2};
        expect(await hact.receive("hvacThermostat", "attributeReport", report)).toStrictEqual({
            local_temperature: 20,
            zone_mode: "energy_saver",
            hact_config: "setpoint_fip",
            fip_setting: "comfort_-2",
        });
        // It listens all the time: nothing is queued for it
        expect(hact.endpoint.command).not.toHaveBeenCalled();
    });
});
