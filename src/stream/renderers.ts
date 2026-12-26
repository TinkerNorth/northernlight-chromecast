import type {
    WebCodecsRenderRequest,
    WebGpuAdapterInfo
} from '../domain/protocol';
import {
    closeMstgWriter,
    isCanvas2dContext,
    isGpuLike,
    isMediaStreamCtor,
    isMstgCtor,
    isMstgWriterSaturated,
    isWebGl2Context,
    isWebGpuContext,
    readRenderAttachmentUsage,
    readWebGpuAdapterInfo,
    releaseWebGl2Context,
    unsupportedError
} from './guards';
import type {
    StreamCanvasHandle,
    StreamFrameRenderer,
    StreamGpuDeviceLike,
    StreamGpuLike,
    StreamScope,
    StreamStagePort,
    StreamVideoFrameLike,
    StreamVideoHandle,
    StreamWebGl2ContextLike,
    VideoPlaybackQualityLike
} from './types';

const WEBGL2_VERT = `#version 300 es
out vec2 vUv;void main(){vec2 a[3]=vec2[3](vec2(-1.,-1.),vec2(3.,-1.),vec2(-1.,3.));vec2 p=a[gl_VertexID];vUv=vec2((p.x+1.)*.5,1.-(p.y+1.)*.5);gl_Position=vec4(p,0.,1.);}`;

const WEBGL2_FRAG = `#version 300 es
precision mediump float;in vec2 vUv;uniform sampler2D uTex;out vec4 fragColor;void main(){fragColor=texture(uTex,vUv);}`;

const WEBGPU_SHADER =
    'struct V{@builtin(position) p:vec4<f32>,@location(0) u:vec2<f32>};' +
    '@vertex fn vsMain(@builtin(vertex_index) i:u32)->V{var a=array<vec2<f32>,3>(vec2<f32>(-1.0,-1.0),vec2<f32>(3.0,-1.0),vec2<f32>(-1.0,3.0));let p=a[i];return V(vec4<f32>(p,0.0,1.0),vec2<f32>((p.x+1.0)*0.5,1.0-(p.y+1.0)*0.5));}' +
    '@group(0) @binding(0) var s:sampler;@group(0) @binding(1) var t:texture_external;' +
    '@fragment fn fsMain(v:V)->@location(0) vec4<f32>{return textureSampleBaseClampToEdge(t,s,v.u);}';

const WEBGPU_CLEAR_COLOR = Object.freeze({ a: 1, b: 0, g: 0, r: 0 });

/**
 * Compile one WebGL2 shader and throw with its info log on failure.
 * @param gl - Active WebGL2 context.
 * @param type - Shader stage constant.
 * @param source - GLSL ES 3.00 source.
 * @returns Compiled shader handle.
 */
function compileShader(
    gl: StreamWebGl2ContextLike,
    type: number,
    source: string
): unknown {
    const shader = gl.createShader(type);

    gl.shaderSource(shader, source);
    gl.compileShader(shader);

    if (gl.getShaderParameter(shader, gl.COMPILE_STATUS) !== true) {
        const log = gl.getShaderInfoLog(shader) ?? 'unknown shader error';

        gl.deleteShader(shader);
        throw new Error(`Shader compile error: ${log}`);
    }

    return shader;
}

/**
 * Compile and link the fullscreen-triangle WebGL2 shader program.
 * @param gl - Active WebGL2 context.
 * @returns Linked program handle.
 */
function createWebGl2Program(gl: StreamWebGl2ContextLike): unknown {
    const vertex = compileShader(gl, gl.VERTEX_SHADER, WEBGL2_VERT);
    let fragment: unknown;

    try {
        fragment = compileShader(gl, gl.FRAGMENT_SHADER, WEBGL2_FRAG);
    } catch (error) {
        gl.deleteShader(vertex);
        throw error;
    }

    const program = gl.createProgram();

    gl.attachShader(program, vertex);
    gl.attachShader(program, fragment);
    gl.linkProgram(program);
    gl.deleteShader(vertex);
    gl.deleteShader(fragment);

    if (gl.getProgramParameter(program, gl.LINK_STATUS) !== true) {
        const log = gl.getProgramInfoLog(program) ?? 'unknown link error';

        gl.deleteProgram(program);
        throw new Error(`Program link error: ${log}`);
    }

    return program;
}

/**
 * Bind and configure a WebGL2 2D texture for linear clamped video frame uploads.
 * @param gl - Active WebGL2 context.
 * @param texture - Texture handle to bind and configure.
 */
function configureWebGl2Texture(
    gl: StreamWebGl2ContextLike,
    texture: unknown
): void {
    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, texture);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
}

/**
 * Build a renderer on a fresh canvas, taking the canvas down when it cannot
 * be built: nothing else would.
 * @param stage - Stage container port.
 * @param build - Builds the renderer.
 * @returns The renderer.
 */
function onCanvas(
    stage: StreamStagePort,
    build: (canvas: StreamCanvasHandle) => StreamFrameRenderer
): StreamFrameRenderer {
    const canvas = stage.mountCanvas();

    try {
        return build(canvas);
    } catch (error) {
        canvas.unmount();
        throw error;
    }
}

/**
 * Create a desynchronized 2D canvas VideoFrame renderer.
 * @param canvas - Mounted canvas.
 * @returns Frozen StreamFrameRenderer.
 */
function create2dRenderer(canvas: StreamCanvasHandle): StreamFrameRenderer {
    const rawContext = canvas.getContext('2d', {
        alpha: false,
        desynchronized: true
    });

    if (!isCanvas2dContext(rawContext)) {
        throw unsupportedError('2D canvas context unavailable');
    }

    let drawn = 0;
    let lastHeight = 0;
    let lastWidth = 0;

    return Object.freeze({
        destroy: (): void => {
            canvas.resize(0, 0);
            canvas.unmount();
        },
        drawnCount: (): number => drawn,
        kind: '2d',
        render: (frame: StreamVideoFrameLike): void => {
            if (frame.displayWidth <= 0 || frame.displayHeight <= 0) {
                return;
            }

            if (
                lastWidth !== frame.displayWidth ||
                lastHeight !== frame.displayHeight
            ) {
                lastWidth = frame.displayWidth;
                lastHeight = frame.displayHeight;
                canvas.resize(lastWidth, lastHeight);
            }

            rawContext.drawImage(
                frame,
                0,
                0,
                frame.displayWidth,
                frame.displayHeight
            );
            drawn += 1;
        },
        webgpuAdapter: null
    });
}

/**
 * Create a desynchronized WebGL2 fullscreen-triangle VideoFrame renderer that
 * reallocates its texture cleanly on coded-dimension switches and releases GPU
 * resources plus WEBGL_lose_context on destroy.
 * @param canvas - Mounted canvas.
 * @returns Frozen StreamFrameRenderer.
 */
function createWebGl2Renderer(canvas: StreamCanvasHandle): StreamFrameRenderer {
    const rawGl = canvas.getContext('webgl2', {
        alpha: false,
        antialias: false,
        depth: false,
        desynchronized: true,
        powerPreference: 'high-performance',
        preserveDrawingBuffer: false,
        stencil: false
    });

    if (!isWebGl2Context(rawGl)) {
        throw unsupportedError('WebGL2 context unavailable');
    }

    let program: unknown;

    try {
        program = createWebGl2Program(rawGl);
    } catch (error) {
        releaseWebGl2Context(rawGl);
        throw error;
    }

    const vao = rawGl.createVertexArray();
    let drawn = 0;
    let lastHeight = 0;
    let lastTexHeight = 0;
    let lastTexWidth = 0;
    let lastWidth = 0;
    let texture = rawGl.createTexture();

    rawGl.useProgram(program);
    rawGl.bindVertexArray(vao);
    configureWebGl2Texture(rawGl, texture);
    rawGl.uniform1i(rawGl.getUniformLocation(program, 'uTex'), 0);

    return Object.freeze({
        destroy: (): void => {
            rawGl.deleteTexture(texture);
            rawGl.deleteVertexArray(vao);
            rawGl.deleteProgram(program);
            releaseWebGl2Context(rawGl);
            canvas.resize(0, 0);
            canvas.unmount();
        },
        drawnCount: (): number => drawn,
        kind: 'webgl2',
        render: (frame: StreamVideoFrameLike): void => {
            if (frame.displayWidth <= 0 || frame.displayHeight <= 0) {
                return;
            }

            if (
                lastWidth !== frame.displayWidth ||
                lastHeight !== frame.displayHeight
            ) {
                lastWidth = frame.displayWidth;
                lastHeight = frame.displayHeight;
                canvas.resize(lastWidth, lastHeight);
                rawGl.viewport(0, 0, lastWidth, lastHeight);
            }

            const texWidth = frame.codedWidth ?? frame.displayWidth;
            const texHeight = frame.codedHeight ?? frame.displayHeight;

            if (
                lastTexWidth !== 0 &&
                (texWidth !== lastTexWidth || texHeight !== lastTexHeight)
            ) {
                rawGl.deleteTexture(texture);
                texture = rawGl.createTexture();
                configureWebGl2Texture(rawGl, texture);
            }

            lastTexWidth = texWidth;
            lastTexHeight = texHeight;

            rawGl.texImage2D(
                rawGl.TEXTURE_2D,
                0,
                rawGl.RGBA,
                rawGl.RGBA,
                rawGl.UNSIGNED_BYTE,
                frame
            );
            rawGl.drawArrays(rawGl.TRIANGLES, 0, 3);

            // A lost context takes every call and draws nothing.
            if (!rawGl.isContextLost()) {
                drawn += 1;
            }
        },
        webgpuAdapter: null
    });
}

/**
 * Build the fullscreen-triangle WebGPU pipeline and linear sampler for a
 * canvas format.
 * @param device - WebGPU device.
 * @param format - Preferred canvas texture format.
 * @returns Pipeline, bind group layout and linear sampler.
 */
function createWebGpuPipeline(
    device: StreamGpuDeviceLike,
    format: string
): {
    readonly bindGroupLayout: unknown;
    readonly pipeline: ReturnType<StreamGpuDeviceLike['createRenderPipeline']>;
    readonly sampler: unknown;
} {
    const shaderModule = device.createShaderModule({ code: WEBGPU_SHADER });
    const pipeline = device.createRenderPipeline({
        fragment: {
            entryPoint: 'fsMain',
            module: shaderModule,
            targets: [{ format }]
        },
        layout: 'auto',
        primitive: { topology: 'triangle-list' },
        vertex: { entryPoint: 'vsMain', module: shaderModule }
    });

    return {
        bindGroupLayout: pipeline.getBindGroupLayout(0),
        pipeline,
        sampler: device.createSampler({
            magFilter: 'linear',
            minFilter: 'linear'
        })
    };
}

/**
 * Build the WebGPU renderer on a mounted canvas.
 * @param gpu - The browser's WebGPU entry point.
 * @param usage - Texture usage of the canvas.
 * @param device - WebGPU device, owned by the renderer from here on.
 * @param canvas - Mounted canvas.
 * @param webgpuAdapter - WebGPU adapter metadata.
 * @returns Frozen StreamFrameRenderer.
 */
function buildWebGpuRenderer(
    gpu: StreamGpuLike,
    usage: number,
    device: StreamGpuDeviceLike,
    canvas: StreamCanvasHandle,
    webgpuAdapter: WebGpuAdapterInfo | null
): StreamFrameRenderer {
    const rawContext = canvas.getContext('webgpu');

    if (!isWebGpuContext(rawContext)) {
        throw unsupportedError('WebGPU canvas context unavailable');
    }

    const format = gpu.getPreferredCanvasFormat();
    const canvasConfig = { alphaMode: 'opaque', device, format, usage };

    rawContext.configure(canvasConfig);

    const { bindGroupLayout, pipeline, sampler } = createWebGpuPipeline(
        device,
        format
    );
    const extTexDesc: { source: StreamVideoFrameLike | null } = {
        source: null
    };
    const extTexEntry: { readonly binding: 1; resource: unknown } = {
        binding: 1,
        resource: null
    };
    const bindGroupDesc = {
        entries: [{ binding: 0, resource: sampler }, extTexEntry],
        layout: bindGroupLayout
    };
    const colorAttachment: {
        readonly clearValue: typeof WEBGPU_CLEAR_COLOR;
        readonly loadOp: 'clear';
        readonly storeOp: 'store';
        view: unknown;
    } = {
        clearValue: WEBGPU_CLEAR_COLOR,
        loadOp: 'clear',
        storeOp: 'store',
        view: null
    };
    const renderPassDesc = { colorAttachments: [colorAttachment] };
    const commandBuffers: [unknown] = [null];
    let drawn = 0;
    let isLost = false;
    let lastHeight = 0;
    let lastWidth = 0;
    const watchDevice = async (): Promise<void> => {
        await device.lost;
        isLost = true;
    };

    void watchDevice();

    return Object.freeze({
        destroy: (): void => {
            rawContext.unconfigure?.();
            device.destroy();
            canvas.resize(0, 0);
            canvas.unmount();
        },
        drawnCount: (): number => drawn,
        kind: 'webgpu',
        render: (frame: StreamVideoFrameLike): void => {
            if (frame.displayWidth <= 0 || frame.displayHeight <= 0) {
                return;
            }

            if (
                lastWidth !== frame.displayWidth ||
                lastHeight !== frame.displayHeight
            ) {
                lastWidth = frame.displayWidth;
                lastHeight = frame.displayHeight;
                canvas.resize(lastWidth, lastHeight);
                rawContext.configure(canvasConfig);
            }

            extTexDesc.source = frame;
            extTexEntry.resource = device.importExternalTexture(extTexDesc);
            extTexDesc.source = null;

            const bindGroup = device.createBindGroup(bindGroupDesc);

            extTexEntry.resource = null;

            const encoder = device.createCommandEncoder();

            colorAttachment.view = rawContext.getCurrentTexture().createView();

            const pass = encoder.beginRenderPass(renderPassDesc);

            colorAttachment.view = null;
            pass.setPipeline(pipeline);
            pass.setBindGroup(0, bindGroup);
            pass.draw(3);
            pass.end();
            commandBuffers[0] = encoder.finish();
            device.queue.submit(commandBuffers);
            commandBuffers[0] = null;

            // A lost device takes every call and draws nothing.
            if (!isLost) {
                drawn += 1;
            }
        },
        webgpuAdapter
    });
}

/**
 * Create a WebGPU importExternalTexture VideoFrame renderer.
 * @param scope - Injected browser scope.
 * @param stage - Stage container port.
 * @returns Frozen StreamFrameRenderer.
 */
async function createWebGpuRenderer(
    scope: StreamScope,
    stage: StreamStagePort
): Promise<StreamFrameRenderer> {
    const { gpu } = scope.navigator;

    if (!isGpuLike(gpu)) {
        throw unsupportedError('navigator.gpu unavailable');
    }

    const adapter = await gpu.requestAdapter({
        powerPreference: 'high-performance'
    });

    if (adapter === null) {
        throw unsupportedError('WebGPU adapter unavailable');
    }

    const device = await adapter.requestDevice();

    try {
        return onCanvas(stage, (canvas) =>
            buildWebGpuRenderer(
                gpu,
                readRenderAttachmentUsage(scope.GPUTextureUsage),
                device,
                canvas,
                readWebGpuAdapterInfo(adapter)
            )
        );
    } catch (error) {
        device.destroy();
        throw error;
    }
}

/**
 * Start MSTG video playback, surfacing non-AbortError rejections while the
 * renderer is active so autoplay or playback failures end the stream cleanly.
 * @param video - Mounted video element handle.
 * @param isDestroyed - Whether the renderer has already been destroyed.
 * @param onPlayError - Optional playback failure callback.
 */
async function startMstgPlayback(
    video: StreamVideoHandle,
    isDestroyed: () => boolean,
    onPlayError?: (error: unknown) => void
): Promise<void> {
    try {
        await video.play();
    } catch (error) {
        if (!isDestroyed()) {
            onPlayError?.(error);
        }
    }
}

/**
 * Create a MediaStreamTrackGenerator renderer feeding a fullscreen video
 * element with bounded in-flight write backpressure, desiredSize gating and
 * playback quality telemetry so slow video sinks never exhaust hardware
 * VideoFrame surface pools.
 * @param scope - Injected browser scope.
 * @param stage - Stage container port.
 * @param onPlayError - Optional callback invoked if video.play() rejects.
 * @returns Frozen StreamFrameRenderer.
 */
function createMstgRenderer(
    scope: StreamScope,
    stage: StreamStagePort,
    onPlayError?: (error: unknown) => void
): StreamFrameRenderer {
    if (
        !isMstgCtor(scope.MediaStreamTrackGenerator) ||
        !isMediaStreamCtor(scope.MediaStream)
    ) {
        throw unsupportedError('MediaStreamTrackGenerator unavailable');
    }

    const generator = new scope.MediaStreamTrackGenerator({ kind: 'video' });
    const writer = generator.writable.getWriter();
    const stream = new scope.MediaStream([generator]);
    const video = stage.mountVideo(true);

    let destroyed = false;
    let dropped = 0;
    let hasPicture = false;
    let inFlightWrites = 0;
    let written = 0;

    video.setSrcObject(stream);
    void startMstgPlayback(video, () => destroyed, onPlayError);

    video.onFirstPicture(() => {
        hasPicture = true;
    });

    const writeMstgFrame = async (
        clone: StreamVideoFrameLike
    ): Promise<void> => {
        try {
            await writer.write(clone);
            written += 1;
        } catch {
            clone.close();
            dropped += 1;
        } finally {
            inFlightWrites -= 1;
        }
    };

    return Object.freeze({
        destroy: (): void => {
            if (destroyed) {
                return;
            }

            destroyed = true;
            void closeMstgWriter(writer);
            generator.stop();
            video.pause();
            video.setSrcObject(null);
            video.unmount();
        },
        drawnCount: (): number => {
            if (!hasPicture || written === 0) {
                return 0;
            }

            const total = video.getPlaybackQuality()?.totalVideoFrames ?? 0;

            return total > 0 ? total : written;
        },
        droppedCount: (): number => dropped,
        getPlaybackQuality: (): VideoPlaybackQualityLike | null =>
            video.getPlaybackQuality(),
        kind: 'mstg',
        render: (frame: StreamVideoFrameLike): void => {
            if (destroyed) {
                return;
            }

            if (isMstgWriterSaturated(writer, inFlightWrites)) {
                dropped += 1;

                return;
            }

            const clone = frame.clone();

            inFlightWrites += 1;
            void writeMstgFrame(clone);
        },
        webgpuAdapter: null
    });
}

/**
 * Select the fastest available WebCodecs video frame renderer in priority
 * order: MSTG zero-copy hardware overlay, WebGL2, then 2D canvas.
 * @param scope - Injected browser scope.
 * @param stage - Stage container port.
 * @param onPlayError - Optional callback invoked if MSTG video.play() rejects.
 * @returns Frozen StreamFrameRenderer.
 */
function createAutoRenderer(
    scope: StreamScope,
    stage: StreamStagePort,
    onPlayError?: (error: unknown) => void
): StreamFrameRenderer {
    if (
        isMstgCtor(scope.MediaStreamTrackGenerator) &&
        isMediaStreamCtor(scope.MediaStream)
    ) {
        try {
            return createMstgRenderer(scope, stage, onPlayError);
        } catch {
            // Fall through to WebGL2 when video MSTG initialization fails.
        }
    }

    try {
        return onCanvas(stage, createWebGl2Renderer);
    } catch {
        return onCanvas(stage, create2dRenderer);
    }
}

/**
 * Instantiate the requested WebCodecs video frame renderer. Auto selects MSTG
 * (zero-copy hardware overlay) with automatic fallback to WebGL2 and finally
 * 2D canvas when earlier backends are unavailable or fail initialization.
 * @param kind - Render request (auto, 2d, webgl2, webgpu or mstg).
 * @param scope - Injected browser scope.
 * @param stage - Stage container port.
 * @param onPlayError - Optional callback invoked if MSTG video.play() rejects.
 * @returns Frozen StreamFrameRenderer.
 */
export async function createWebCodecsRenderer(
    kind: WebCodecsRenderRequest,
    scope: StreamScope,
    stage: StreamStagePort,
    onPlayError?: (error: unknown) => void
): Promise<StreamFrameRenderer> {
    if (kind === 'auto') {
        return createAutoRenderer(scope, stage, onPlayError);
    }

    if (kind === '2d') {
        return onCanvas(stage, create2dRenderer);
    }

    if (kind === 'webgl2') {
        return onCanvas(stage, createWebGl2Renderer);
    }

    if (kind === 'webgpu') {
        return createWebGpuRenderer(scope, stage);
    }

    return createMstgRenderer(scope, stage, onPlayError);
}
