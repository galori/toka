#[cfg(feature = "native-e2e")]
use gtk::gdk::prelude::WindowExtManual;
use gtk::glib::translate::IntoGlib;
use gtk::prelude::*;
use libloading::Library;
use serde::Serialize;
use std::{
    ffi::{c_char, c_int, c_void, CStr, CString},
    ptr,
    sync::{Arc, Mutex},
};
use tauri::{App, Emitter, Manager};

const MPV_FORMAT_STRING: c_int = 1;
const MPV_FORMAT_FLAG: c_int = 3;
const MPV_FORMAT_INT64: c_int = 4;
const MPV_FORMAT_DOUBLE: c_int = 5;
const MPV_RENDER_PARAM_API_TYPE: c_int = 1;
const MPV_RENDER_PARAM_OPENGL_INIT_PARAMS: c_int = 2;
const MPV_RENDER_PARAM_OPENGL_FBO: c_int = 3;
const MPV_RENDER_PARAM_FLIP_Y: c_int = 4;
// The one bit of mpv_render_context_update's answer that means "there is a new
// frame to draw".
const MPV_RENDER_UPDATE_FRAME: u64 = 1;
const GL_FRAMEBUFFER_BINDING: u32 = 0x8CA6;
#[cfg(feature = "native-e2e")]
const GL_READ_FRAMEBUFFER: u32 = 0x8CA8;
#[cfg(feature = "native-e2e")]
const GL_READ_FRAMEBUFFER_BINDING: u32 = 0x8CAA;
#[cfg(feature = "native-e2e")]
const GL_UNSIGNED_BYTE: u32 = 0x1401;
#[cfg(feature = "native-e2e")]
const GL_RGBA: u32 = 0x1908;

type MpvHandle = c_void;
type MpvRenderContext = c_void;
type GlGetIntegerv = unsafe extern "C" fn(u32, *mut c_int);
#[cfg(feature = "native-e2e")]
type GlReadPixels = unsafe extern "C" fn(c_int, c_int, c_int, c_int, u32, u32, *mut c_void);
#[cfg(feature = "native-e2e")]
type GlBindFramebuffer = unsafe extern "C" fn(u32, u32);
#[cfg(feature = "native-e2e")]
type GlGetError = unsafe extern "C" fn() -> u32;
#[cfg(feature = "native-e2e")]
type GlGetString = unsafe extern "C" fn(u32) -> *const c_char;
#[cfg(feature = "native-e2e")]
const GL_RENDERER: u32 = 0x1F01;
#[cfg(feature = "native-e2e")]
const GL_VERSION: u32 = 0x1F02;

#[repr(C)]
struct MpvRenderParam {
    kind: c_int,
    data: *mut c_void,
}

#[repr(C)]
struct MpvOpenGlInitParams {
    get_proc_address: Option<unsafe extern "C" fn(*mut c_void, *const c_char) -> *mut c_void>,
    get_proc_address_ctx: *mut c_void,
}

#[repr(C)]
struct MpvOpenGlFbo {
    fbo: c_int,
    width: c_int,
    height: c_int,
    internal_format: c_int,
}

type MpvCreate = unsafe extern "C" fn() -> *mut MpvHandle;
type MpvInitialize = unsafe extern "C" fn(*mut MpvHandle) -> c_int;
type MpvTerminateDestroy = unsafe extern "C" fn(*mut MpvHandle);
type MpvSetOptionString =
    unsafe extern "C" fn(*mut MpvHandle, *const c_char, *const c_char) -> c_int;
type MpvCommand = unsafe extern "C" fn(*mut MpvHandle, *const *const c_char) -> c_int;
type MpvSetProperty =
    unsafe extern "C" fn(*mut MpvHandle, *const c_char, c_int, *mut c_void) -> c_int;
type MpvGetProperty =
    unsafe extern "C" fn(*mut MpvHandle, *const c_char, c_int, *mut c_void) -> c_int;
type MpvErrorString = unsafe extern "C" fn(c_int) -> *const c_char;
type MpvFree = unsafe extern "C" fn(*mut c_void);
type MpvRenderContextCreate =
    unsafe extern "C" fn(*mut *mut MpvRenderContext, *mut MpvHandle, *mut MpvRenderParam) -> c_int;
type MpvRenderContextRender =
    unsafe extern "C" fn(*mut MpvRenderContext, *mut MpvRenderParam) -> c_int;
type MpvRenderContextUpdate = unsafe extern "C" fn(*mut MpvRenderContext) -> u64;
type MpvRenderContextFree = unsafe extern "C" fn(*mut MpvRenderContext);

struct MpvApi {
    _library: Library,
    create: MpvCreate,
    initialize: MpvInitialize,
    terminate_destroy: MpvTerminateDestroy,
    set_option_string: MpvSetOptionString,
    command: MpvCommand,
    set_property: MpvSetProperty,
    get_property: MpvGetProperty,
    error_string: MpvErrorString,
    free: MpvFree,
    render_context_create: MpvRenderContextCreate,
    render_context_render: MpvRenderContextRender,
    render_context_update: MpvRenderContextUpdate,
    render_context_free: MpvRenderContextFree,
}

impl MpvApi {
    unsafe fn load() -> Result<Self, String> {
        let library = Library::new("libmpv.so.2")
            .map_err(|error| format!("libmpv could not be loaded: {error}"))?;
        macro_rules! symbol {
            ($name:literal, $kind:ty) => {{
                *library
                    .get::<$kind>(concat!($name, "\0").as_bytes())
                    .map_err(|error| format!("libmpv is missing {}: {error}", $name))?
            }};
        }
        Ok(Self {
            create: symbol!("mpv_create", MpvCreate),
            initialize: symbol!("mpv_initialize", MpvInitialize),
            terminate_destroy: symbol!("mpv_terminate_destroy", MpvTerminateDestroy),
            set_option_string: symbol!("mpv_set_option_string", MpvSetOptionString),
            command: symbol!("mpv_command", MpvCommand),
            set_property: symbol!("mpv_set_property", MpvSetProperty),
            get_property: symbol!("mpv_get_property", MpvGetProperty),
            error_string: symbol!("mpv_error_string", MpvErrorString),
            free: symbol!("mpv_free", MpvFree),
            render_context_create: symbol!("mpv_render_context_create", MpvRenderContextCreate),
            render_context_render: symbol!("mpv_render_context_render", MpvRenderContextRender),
            render_context_update: symbol!("mpv_render_context_update", MpvRenderContextUpdate),
            render_context_free: symbol!("mpv_render_context_free", MpvRenderContextFree),
            _library: library,
        })
    }
}

struct Mpv {
    api: MpvApi,
    handle: *mut MpvHandle,
    render_context: *mut MpvRenderContext,
    #[cfg(feature = "native-e2e")]
    last_frame_color: Option<[u8; 3]>,
    #[cfg(feature = "native-e2e")]
    last_render_size: Option<[c_int; 2]>,
    #[cfg(feature = "native-e2e")]
    last_framebuffer: Option<c_int>,
    #[cfg(feature = "native-e2e")]
    render_count: u64,
    #[cfg(feature = "native-e2e")]
    last_probe_colors: Option<[[u8; 3]; 5]>,
    #[cfg(feature = "native-e2e")]
    max_center_color: [u8; 3],
    #[cfg(feature = "native-e2e")]
    max_any_color: [u8; 3],
    #[cfg(feature = "native-e2e")]
    blue_render_count: u64,
    #[cfg(feature = "native-e2e")]
    last_gl_error: u32,
    #[cfg(feature = "native-e2e")]
    gl_renderer: Option<String>,
    #[cfg(feature = "native-e2e")]
    gl_version: Option<String>,
    #[cfg(feature = "native-e2e")]
    last_grid: Option<Vec<String>>,
    #[cfg(feature = "native-e2e")]
    last_grid_render_index: u64,
}

// libmpv serializes access to a handle. Toka additionally protects it with the mutex below.
unsafe impl Send for Mpv {}

impl Mpv {
    fn new() -> Result<Self, String> {
        let api = unsafe { MpvApi::load()? };
        let handle = unsafe { (api.create)() };
        if handle.is_null() {
            return Err("libmpv could not create a playback context.".into());
        }
        let mut player = Self {
            api,
            handle,
            render_context: ptr::null_mut(),
            #[cfg(feature = "native-e2e")]
            last_frame_color: None,
            #[cfg(feature = "native-e2e")]
            last_render_size: None,
            #[cfg(feature = "native-e2e")]
            last_framebuffer: None,
            #[cfg(feature = "native-e2e")]
            render_count: 0,
            #[cfg(feature = "native-e2e")]
            last_probe_colors: None,
            #[cfg(feature = "native-e2e")]
            max_center_color: [0; 3],
            #[cfg(feature = "native-e2e")]
            max_any_color: [0; 3],
            #[cfg(feature = "native-e2e")]
            blue_render_count: 0,
            #[cfg(feature = "native-e2e")]
            last_gl_error: 0,
            #[cfg(feature = "native-e2e")]
            gl_renderer: None,
            #[cfg(feature = "native-e2e")]
            gl_version: None,
            #[cfg(feature = "native-e2e")]
            last_grid: None,
            #[cfg(feature = "native-e2e")]
            last_grid_render_index: 0,
        };
        player.set_option("vo", "libmpv")?;
        #[cfg(feature = "native-e2e")]
        player.set_option("hwdec", "no")?;
        #[cfg(feature = "native-e2e")]
        let e2e_log_file = std::env::var("TOKA_E2E_MPV_LOG")
            .unwrap_or_else(|_| "/tmp/toka-mpv-e2e.log".to_owned());
        #[cfg(feature = "native-e2e")]
        player.set_option("log-file", &e2e_log_file)?;
        // llvmpipe silently loses mpv's multi-pass pipeline (render into
        // intermediate FBO textures, then a final scaled pass) on some
        // launches: the whole process then presents black with zero GL
        // errors (#57). Dumb mode collapses rendering to one direct pass
        // with no intermediate textures, which made the E2E readback
        // deterministic — pure blue every frame — while still exercising
        // real decode, upload, draw, and readback.
        #[cfg(feature = "native-e2e")]
        player.set_option("gpu-dumb-mode", "yes")?;
        #[cfg(not(feature = "native-e2e"))]
        player.set_option("hwdec", "auto-safe")?;
        player.set_option("keep-open", "yes")?;
        // Pick up `talk.en.srt` beside `talk.mp4`, matching Toka's own sidecar
        // detection rather than only exact filename matches.
        player.set_option("sub-auto", "fuzzy")?;
        player.set_option("terminal", "no")?;
        player.set_option("input-default-bindings", "no")?;
        player.check(unsafe { (player.api.initialize)(player.handle) })?;
        Ok(player)
    }

    fn check(&self, code: c_int) -> Result<(), String> {
        if code >= 0 {
            return Ok(());
        }
        let message = unsafe { CStr::from_ptr((self.api.error_string)(code)) }.to_string_lossy();
        Err(format!("libmpv: {message}"))
    }

    fn set_option(&mut self, name: &str, value: &str) -> Result<(), String> {
        let name = CString::new(name).unwrap();
        let value = CString::new(value).unwrap();
        self.check(unsafe {
            (self.api.set_option_string)(self.handle, name.as_ptr(), value.as_ptr())
        })
    }

    fn command(&mut self, values: &[&str]) -> Result<(), String> {
        let values: Vec<CString> = values
            .iter()
            .map(|value| {
                CString::new(*value).map_err(|_| "A playback value contained a null byte.")
            })
            .collect::<Result<_, _>>()?;
        let mut pointers: Vec<*const c_char> = values.iter().map(|value| value.as_ptr()).collect();
        pointers.push(ptr::null());
        self.check(unsafe { (self.api.command)(self.handle, pointers.as_ptr()) })
    }

    fn set_flag(&mut self, name: &str, value: bool) -> Result<(), String> {
        let name = CString::new(name).unwrap();
        let mut value: c_int = value.into();
        self.check(unsafe {
            (self.api.set_property)(
                self.handle,
                name.as_ptr(),
                MPV_FORMAT_FLAG,
                (&mut value as *mut c_int).cast(),
            )
        })
    }

    fn set_i64(&mut self, name: &str, value: i64) -> Result<(), String> {
        let name = CString::new(name).unwrap();
        let mut value = value;
        self.check(unsafe {
            (self.api.set_property)(
                self.handle,
                name.as_ptr(),
                MPV_FORMAT_INT64,
                (&mut value as *mut i64).cast(),
            )
        })
    }
    fn set_double(&mut self, name: &str, value: f64) -> Result<(), String> {
        let name = CString::new(name).unwrap();
        let mut value = value;
        self.check(unsafe {
            (self.api.set_property)(
                self.handle,
                name.as_ptr(),
                MPV_FORMAT_DOUBLE,
                (&mut value as *mut f64).cast(),
            )
        })
    }

    fn get_double(&self, name: &str) -> Option<f64> {
        let name = CString::new(name).ok()?;
        let mut value: f64 = 0.0;
        let code = unsafe {
            (self.api.get_property)(
                self.handle,
                name.as_ptr(),
                MPV_FORMAT_DOUBLE,
                (&mut value as *mut f64).cast(),
            )
        };
        (code >= 0 && value.is_finite()).then_some(value)
    }

    fn get_flag(&self, name: &str) -> Option<bool> {
        let name = CString::new(name).ok()?;
        let mut value: c_int = 0;
        let code = unsafe {
            (self.api.get_property)(
                self.handle,
                name.as_ptr(),
                MPV_FORMAT_FLAG,
                (&mut value as *mut c_int).cast(),
            )
        };
        (code >= 0).then_some(value != 0)
    }

    // Whether mpv has a frame waiting to be drawn. Asking is the whole point:
    // a render with nothing new to show still walks mpv's renderer and the GL
    // driver behind it, and neither is free to do several million times a
    // night.
    // A renderer that has not been built yet answers yes, because building it
    // is what the first render does.
    fn wants_frame(&self) -> bool {
        if self.render_context.is_null() {
            return true;
        }
        let update = unsafe { (self.api.render_context_update)(self.render_context) };
        update & MPV_RENDER_UPDATE_FRAME != 0
    }

    fn get_string(&self, name: &str) -> Option<String> {
        let name = CString::new(name).ok()?;
        let mut value: *mut c_char = ptr::null_mut();
        let code = unsafe {
            (self.api.get_property)(
                self.handle,
                name.as_ptr(),
                MPV_FORMAT_STRING,
                (&mut value as *mut *mut c_char).cast(),
            )
        };
        if code < 0 || value.is_null() {
            return None;
        }
        let text = unsafe { CStr::from_ptr(value) }
            .to_string_lossy()
            .into_owned();
        unsafe { (self.api.free)(value.cast()) };
        Some(text)
    }

    fn get_i64(&self, name: &str) -> Option<i64> {
        let name = CString::new(name).ok()?;
        let mut value: i64 = 0;
        let code = unsafe {
            (self.api.get_property)(
                self.handle,
                name.as_ptr(),
                MPV_FORMAT_INT64,
                (&mut value as *mut i64).cast(),
            )
        };
        (code >= 0).then_some(value)
    }

    fn initialize_renderer(&mut self) -> Result<(), String> {
        if !self.render_context.is_null() {
            return Ok(());
        }
        let api_type = b"opengl\0";
        let mut init = MpvOpenGlInitParams {
            get_proc_address: Some(get_proc_address),
            get_proc_address_ctx: ptr::null_mut(),
        };
        let mut params = [
            MpvRenderParam {
                kind: MPV_RENDER_PARAM_API_TYPE,
                data: api_type.as_ptr().cast_mut().cast(),
            },
            MpvRenderParam {
                kind: MPV_RENDER_PARAM_OPENGL_INIT_PARAMS,
                data: (&mut init as *mut MpvOpenGlInitParams).cast(),
            },
            MpvRenderParam {
                kind: 0,
                data: ptr::null_mut(),
            },
        ];
        let mut context = ptr::null_mut();
        self.check(unsafe {
            (self.api.render_context_create)(&mut context, self.handle, params.as_mut_ptr())
        })?;
        self.render_context = context;
        #[cfg(feature = "native-e2e")]
        unsafe {
            // Identify the GL context this launch actually created, so runs
            // that come up with a different driver or version are visible.
            let renderer = (EPOXY_GL_GET_STRING)(GL_RENDERER);
            if !renderer.is_null() {
                self.gl_renderer = Some(CStr::from_ptr(renderer).to_string_lossy().into_owned());
            }
            let version = (EPOXY_GL_GET_STRING)(GL_VERSION);
            if !version.is_null() {
                self.gl_version = Some(CStr::from_ptr(version).to_string_lossy().into_owned());
            }
        }
        Ok(())
    }

    fn render(&mut self, width: c_int, height: c_int) -> Result<(), String> {
        self.initialize_renderer()?;
        let mut framebuffer: c_int = 0;
        unsafe { (EPOXY_GL_GET_INTEGERV)(GL_FRAMEBUFFER_BINDING, &mut framebuffer) };
        #[cfg(feature = "native-e2e")]
        {
            self.last_render_size = Some([width, height]);
            self.last_framebuffer = Some(framebuffer);
            self.render_count += 1;
        }
        let mut fbo = MpvOpenGlFbo {
            fbo: framebuffer,
            width,
            height,
            internal_format: 0,
        };
        let mut flip: c_int = 1;
        let mut params = [
            MpvRenderParam {
                kind: MPV_RENDER_PARAM_OPENGL_FBO,
                data: (&mut fbo as *mut MpvOpenGlFbo).cast(),
            },
            MpvRenderParam {
                kind: MPV_RENDER_PARAM_FLIP_Y,
                data: (&mut flip as *mut c_int).cast(),
            },
            MpvRenderParam {
                kind: 0,
                data: ptr::null_mut(),
            },
        ];
        self.check(unsafe {
            (self.api.render_context_render)(self.render_context, params.as_mut_ptr())
        })?;
        #[cfg(feature = "native-e2e")]
        unsafe {
            // mpv's GL backend leaves framebuffer 0 bound after rendering, so
            // the frame it just drew must be read through an explicit
            // GL_READ_FRAMEBUFFER binding of the GLArea framebuffer it
            // targeted; reading the ambient binding samples the never-drawn
            // default framebuffer and always returns black.
            let mut read_framebuffer: c_int = 0;
            (EPOXY_GL_GET_INTEGERV)(GL_READ_FRAMEBUFFER_BINDING, &mut read_framebuffer);
            (EPOXY_GL_BIND_FRAMEBUFFER)(GL_READ_FRAMEBUFFER, framebuffer as u32);
            let points = [
                [width / 2, height / 2],
                [width / 4, height / 2],
                [3 * width / 4, height / 2],
                [width / 2, height / 4],
                [width / 2, 3 * height / 4],
            ];
            let mut colors = [[0_u8; 3]; 5];
            for (point, slot) in points.iter().zip(colors.iter_mut()) {
                let mut color = [0_u8; 4];
                (EPOXY_GL_READ_PIXELS)(
                    point[0],
                    point[1],
                    1,
                    1,
                    GL_RGBA,
                    GL_UNSIGNED_BYTE,
                    color.as_mut_ptr().cast(),
                );
                *slot = rgb_from_rgba(color);
            }
            self.last_gl_error = (EPOXY_GL_GET_ERROR)();
            // Periodically map the whole framebuffer coarsely so failures show
            // where anything was drawn: 'B' blue, '.' near-black, '#' other.
            if self.render_count % 120 == 0 && width > 0 && height > 0 {
                const COLUMNS: c_int = 24;
                const ROWS: c_int = 10;
                let mut grid = Vec::with_capacity(ROWS as usize);
                for row in 0..ROWS {
                    let mut line = String::with_capacity(COLUMNS as usize);
                    for column in 0..COLUMNS {
                        let x = (2 * column + 1) * width / (2 * COLUMNS);
                        let y = (2 * row + 1) * height / (2 * ROWS);
                        let mut color = [0_u8; 4];
                        (EPOXY_GL_READ_PIXELS)(
                            x,
                            y,
                            1,
                            1,
                            GL_RGBA,
                            GL_UNSIGNED_BYTE,
                            color.as_mut_ptr().cast(),
                        );
                        let (red, green, blue) = (
                            u16::from(color[0]),
                            u16::from(color[1]),
                            u16::from(color[2]),
                        );
                        line.push(if blue > 180 && blue > red * 2 && blue > green * 2 {
                            'B'
                        } else if red < 8 && green < 8 && blue < 8 {
                            '.'
                        } else {
                            '#'
                        });
                    }
                    grid.push(line);
                }
                self.last_grid = Some(grid);
                self.last_grid_render_index = self.render_count;
            }
            (EPOXY_GL_BIND_FRAMEBUFFER)(GL_READ_FRAMEBUFFER, read_framebuffer as u32);
            let center = colors[0];
            self.last_frame_color = Some(center);
            self.last_probe_colors = Some(colors);
            for channel in 0..3 {
                self.max_center_color[channel] =
                    self.max_center_color[channel].max(center[channel]);
                for color in &colors {
                    self.max_any_color[channel] = self.max_any_color[channel].max(color[channel]);
                }
            }
            if colors.iter().any(|c| {
                let (red, green, blue) = (u16::from(c[0]), u16::from(c[1]), u16::from(c[2]));
                blue > 180 && blue > red * 2 && blue > green * 2
            }) {
                self.blue_render_count += 1;
            }
        }
        Ok(())
    }
}

impl Drop for Mpv {
    fn drop(&mut self) {
        unsafe {
            if !self.render_context.is_null() {
                (self.api.render_context_free)(self.render_context);
            }
            (self.api.terminate_destroy)(self.handle);
        }
    }
}

#[link(name = "epoxy")]
extern "C" {
    // libepoxy exports OpenGL entry points as dispatch-pointer objects, not
    // functions. Declaring this symbol as a function makes the CPU execute the
    // writable pointer storage itself and segfault as soon as rendering starts.
    #[link_name = "epoxy_glGetIntegerv"]
    static EPOXY_GL_GET_INTEGERV: GlGetIntegerv;
    #[cfg(feature = "native-e2e")]
    #[link_name = "epoxy_glReadPixels"]
    static EPOXY_GL_READ_PIXELS: GlReadPixels;
    #[cfg(feature = "native-e2e")]
    #[link_name = "epoxy_glBindFramebuffer"]
    static EPOXY_GL_BIND_FRAMEBUFFER: GlBindFramebuffer;
    #[cfg(feature = "native-e2e")]
    #[link_name = "epoxy_glGetError"]
    static EPOXY_GL_GET_ERROR: GlGetError;
    #[cfg(feature = "native-e2e")]
    #[link_name = "epoxy_glGetString"]
    static EPOXY_GL_GET_STRING: GlGetString;
}

#[link(name = "EGL")]
extern "C" {
    fn eglGetProcAddress(name: *const c_char) -> *mut c_void;
}

#[link(name = "GLX")]
extern "C" {
    fn glXGetProcAddress(name: *const u8) -> *mut c_void;
}

unsafe extern "C" fn get_proc_address(_context: *mut c_void, name: *const c_char) -> *mut c_void {
    let address = eglGetProcAddress(name);
    if address.is_null() {
        glXGetProcAddress(name.cast())
    } else {
        address
    }
}

// A whole-screen sample of what X11 actually presented, so a failure can tell
// "the video was drawn somewhere unexpected" apart from "it was never drawn".
#[cfg(feature = "native-e2e")]
#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ComposedProbe {
    root_size: [i32; 2],
    origin: [i32; 2],
    alloc: [i32; 4],
    grid: Vec<String>,
    blue_at: Option<[i32; 2]>,
    blue_count: u32,
}

/// Why the video surface is showing nothing, and whether anything can still
/// recover from it. A failure that belongs to one file has to go when the next
/// file is loaded, or a single unplayable video leaves every later one looking
/// broken too; a renderer that never started is fatal and stays.
#[derive(Default)]
struct RenderError {
    message: Option<String>,
    fatal: bool,
}

pub struct NativePlayer {
    mpv: Mutex<Result<Mpv, String>>,
    render_error: Mutex<RenderError>,
    // Unlike the GL framebuffer probes, this is sampled from the GTK window
    // after GTK has composited the GL area and WebView together.
    #[cfg(feature = "native-e2e")]
    composed_frame_color: Mutex<Option<[u8; 3]>>,
    #[cfg(feature = "native-e2e")]
    visible_blue_render_count: Mutex<u64>,
    #[cfg(feature = "native-e2e")]
    composed_probe: Mutex<Option<ComposedProbe>>,
}

impl NativePlayer {
    pub fn new() -> Arc<Self> {
        Self::from_mpv(Mpv::new())
    }

    fn from_mpv(mpv: Result<Mpv, String>) -> Arc<Self> {
        Arc::new(Self {
            mpv: Mutex::new(mpv),
            render_error: Mutex::new(RenderError::default()),
            #[cfg(feature = "native-e2e")]
            composed_frame_color: Mutex::new(None),
            #[cfg(feature = "native-e2e")]
            visible_blue_render_count: Mutex::new(0),
            #[cfg(feature = "native-e2e")]
            composed_probe: Mutex::new(None),
        })
    }

    fn with_mpv<T>(
        &self,
        operation: impl FnOnce(&mut Mpv) -> Result<T, String>,
    ) -> Result<T, String> {
        let mut guard = self
            .mpv
            .lock()
            .map_err(|_| "The video player stopped unexpectedly.".to_string())?;
        match guard.as_mut() {
            Ok(mpv) => operation(mpv),
            Err(error) => Err(error.clone()),
        }
    }

    fn render(&self, width: c_int, height: c_int) -> Result<(), String> {
        let result = self.with_mpv(|mpv| mpv.render(width, height));
        if let Err(error) = &result {
            self.record_render_failure(error.clone());
        }
        result
    }

    fn wants_frame(&self) -> bool {
        self.with_mpv(|mpv| Ok(mpv.wants_frame())).unwrap_or(false)
    }

    fn render_error(&self) -> Option<String> {
        self.render_error.lock().ok()?.message.clone()
    }

    /// A file that failed to draw. Reported until another file is loaded, but
    /// never in place of the setup failure that would have caused it.
    fn record_render_failure(&self, error: String) {
        if let Ok(mut render_error) = self.render_error.lock() {
            if !render_error.fatal {
                render_error.message = Some(error);
            }
        }
    }

    /// A renderer that never came up. Nothing the viewer does afterwards will
    /// produce a frame, so this is reported for the rest of the session.
    fn set_fatal_render_error(&self, error: String) {
        if let Ok(mut render_error) = self.render_error.lock() {
            render_error.message = Some(error);
            render_error.fatal = true;
        }
    }

    /// Drops a failure that belonged to the file being replaced, keeping one
    /// the renderer itself will never get past.
    fn clear_recoverable_render_error(&self) {
        if let Ok(mut render_error) = self.render_error.lock() {
            if !render_error.fatal {
                render_error.message = None;
            }
        }
    }

    #[cfg(feature = "native-e2e")]
    fn record_composed_pixel(&self, color: [u8; 3]) {
        if let Ok(mut last) = self.composed_frame_color.lock() {
            *last = Some(color);
        }
        if is_blue(&color) {
            if let Ok(mut count) = self.visible_blue_render_count.lock() {
                *count += 1;
            }
        }
    }

    #[cfg(feature = "native-e2e")]
    fn composed_frame_color(&self) -> Option<[u8; 3]> {
        self.composed_frame_color.lock().ok()?.to_owned()
    }

    #[cfg(feature = "native-e2e")]
    fn visible_blue_render_count(&self) -> u64 {
        self.visible_blue_render_count
            .lock()
            .map(|count| *count)
            .unwrap_or(0)
    }

    #[cfg(feature = "native-e2e")]
    fn record_composed_probe(&self, probe: ComposedProbe) {
        if let Ok(mut last) = self.composed_probe.lock() {
            *last = Some(probe);
        }
    }

    #[cfg(feature = "native-e2e")]
    fn composed_probe(&self) -> Option<ComposedProbe> {
        self.composed_probe.lock().ok()?.clone()
    }
}

#[cfg(feature = "native-e2e")]
fn is_blue(pixel: &[u8]) -> bool {
    pixel[2] > 180
        && u16::from(pixel[2]) > u16::from(pixel[0]) * 2
        && u16::from(pixel[2]) > u16::from(pixel[1]) * 2
}

// Reads the entire X root window once and reduces it to a coarse character
// grid. Sampling the whole screen rather than a single point means a failure
// reports where the picture landed, not merely that one coordinate was dark.
#[cfg(feature = "native-e2e")]
fn scan_root_window(
    root: &gtk::gdk::Window,
    origin: (i32, i32),
    alloc: (i32, i32, i32, i32),
) -> Option<ComposedProbe> {
    let (root_width, root_height) = (root.width(), root.height());
    if root_width <= 0 || root_height <= 0 {
        return None;
    }
    let pixbuf = root.pixbuf(0, 0, root_width, root_height)?;
    let rowstride = pixbuf.rowstride() as usize;
    let channels = pixbuf.n_channels() as usize;
    let bytes = pixbuf.read_pixel_bytes();
    let pixels = bytes.as_ref();

    let (columns, rows) = (48usize, 24usize);
    let mut grid = Vec::with_capacity(rows);
    let mut blue_at = None;
    let mut blue_count = 0;
    for row in 0..rows {
        let y = row * root_height as usize / rows;
        let mut line = String::with_capacity(columns);
        for column in 0..columns {
            let x = column * root_width as usize / columns;
            let offset = y * rowstride + x * channels;
            let Some(pixel) = pixels.get(offset..offset + 3) else {
                line.push('?');
                continue;
            };
            if is_blue(pixel) {
                blue_count += 1;
                blue_at.get_or_insert([x as i32, y as i32]);
                line.push('B');
            } else if u16::from(pixel[0]) + u16::from(pixel[1]) + u16::from(pixel[2]) > 90 {
                line.push('#');
            } else {
                line.push('.');
            }
        }
        grid.push(line);
    }

    Some(ComposedProbe {
        root_size: [root_width, root_height],
        origin: [origin.0, origin.1],
        alloc: [alloc.0, alloc.1, alloc.2, alloc.3],
        grid,
        blue_at,
        blue_count,
    })
}

#[derive(Clone, Copy)]
struct VideoBounds {
    x: i32,
    y: i32,
    width: i32,
    height: i32,
    visible: bool,
}

/// GTK3's Wayland backend leaves the video's GL subsurface stale when the
/// compositor resizes the window after a fullscreen toggle (Tiling Shell
/// animates a snapped window back into its tile): the old picture flickers
/// across the window behind the controls. The same surface is clean under
/// XWayland, so Toka asks for X11 unless the user has chosen a backend.
fn gdk_backend_to_force(current: Option<&std::ffi::OsStr>) -> Option<&'static str> {
    match current {
        Some(value) if !value.is_empty() => None,
        _ => Some("x11"),
    }
}

/// Must run before GTK starts, while the process is still single-threaded.
pub fn prefer_x11() {
    if let Some(backend) = gdk_backend_to_force(std::env::var_os("GDK_BACKEND").as_deref()) {
        std::env::set_var("GDK_BACKEND", backend);
    }
}

static VIDEO_BOUNDS_SENDER: Mutex<Option<gtk::glib::Sender<VideoBounds>>> = Mutex::new(None);

fn disconnect_incompatible_resize_handlers(webview: &gtk::Widget) {
    // Tauri's Linux mouse and touch resize handlers assume the webview is still a
    // direct child of Tao's GtkBox. The player wraps it in a GtkOverlay, so those
    // handlers panic while walking the widget hierarchy. Toka uses a decorated
    // window and does not need the borderless-window resize handlers.
    unsafe {
        for signal_name in [
            b"button-press-event\0".as_slice(),
            b"touch-event\0".as_slice(),
        ] {
            let signal_id = gtk::glib::gobject_ffi::g_signal_lookup(
                signal_name.as_ptr().cast(),
                webview.type_().into_glib(),
            );
            if signal_id != 0 {
                gtk::glib::gobject_ffi::g_signal_handlers_disconnect_matched(
                    webview.as_ptr().cast(),
                    gtk::glib::gobject_ffi::G_SIGNAL_MATCH_ID,
                    signal_id,
                    0,
                    std::ptr::null_mut(),
                    std::ptr::null_mut(),
                    std::ptr::null_mut(),
                );
            }
        }
    }
}

/// Moves the WebView out of the window's box and into an overlay it shares with
/// the video area, so mpv can paint over it.
fn mount_web_view_over_video(vbox: &gtk::Box, web_view: &gtk::Widget, overlay: &gtk::Overlay) {
    vbox.remove(web_view);
    overlay.add(web_view);
    vbox.pack_start(overlay, true, true, 0);
    // Unparenting the WebView takes the window's focus widget with it, and this
    // is the one wry focused when the window opened. Nothing hands it back, so
    // without this the window starts with its keyboard pointed at nothing: the
    // search field can hold the document's focus and still never see a
    // keystroke until a click returns the WebView to the keyboard.
    web_view.grab_focus();
}

/// Draws the video above the WebView while leaving the pointer to the WebView,
/// so a click on the picture reaches the page beneath it.
fn mount_video_over_web_view(overlay: &gtk::Overlay, video_area: &gtk::GLArea) {
    overlay.add_overlay(video_area);
    overlay.set_overlay_pass_through(video_area, true);
}

pub fn install(app: &mut App, player: Arc<NativePlayer>) -> Result<(), Box<dyn std::error::Error>> {
    let window = app
        .get_webview_window("main")
        .ok_or("The main window was not created.")?;
    let vbox = window.default_vbox()?;
    let webview = vbox
        .children()
        .into_iter()
        .next()
        .ok_or("The web view was not created.")?;
    disconnect_incompatible_resize_handlers(&webview);

    let overlay = gtk::Overlay::new();
    let video_area = gtk::GLArea::new();
    video_area.set_auto_render(false);
    video_area.set_has_alpha(false);
    video_area.set_halign(gtk::Align::Start);
    video_area.set_valign(gtk::Align::Start);
    video_area.set_size_request(1, 1);
    mount_web_view_over_video(&vbox, &webview, &overlay);
    // WebKitGTK paints an opaque backing surface, including CSS-transparent
    // regions. Keep the GL area above it or a healthy mpv framebuffer is still
    // hidden behind the WebView's black player background.
    mount_video_over_web_view(&overlay, &video_area);
    // A click on the picture does what the play button does, as in most
    // players. The GL surface draws above the page in its own native window,
    // where the overlay's pass-through does not deliver every click to the
    // WebView beneath it, so the click is handed to the page as an event for
    // the player to answer with the same toggle its own click runs. Where the
    // pass-through does deliver it, this window never sees the click, so the
    // picture cannot toggle twice.
    video_area.add_events(gtk::gdk::EventMask::BUTTON_PRESS_MASK);
    let clicked = app.handle().clone();
    video_area.connect_button_press_event(move |_, event| {
        if event.event_type() == gtk::gdk::EventType::ButtonPress
            && event.button() == gtk::gdk::BUTTON_PRIMARY
        {
            let _ = clicked.emit("native-video-click", ());
        }
        gtk::glib::Propagation::Proceed
    });

    let realize_player = player.clone();
    video_area.connect_realize(move |area| {
        area.make_current();
        if let Some(error) = area.error() {
            let error = format!("OpenGL context creation failed: {error}");
            realize_player.set_fatal_render_error(error);
        } else if let Err(error) = realize_player.with_mpv(Mpv::initialize_renderer) {
            realize_player.set_fatal_render_error(error);
        }
        area.hide();
    });
    let render_player = player.clone();
    video_area.connect_render(move |area, _| {
        let scale = area.scale_factor();
        let width = area.allocated_width().saturating_mul(scale);
        let height = area.allocated_height().saturating_mul(scale);
        if let Err(error) = render_player.render(width, height) {
            eprintln!("{error}");
        }
        gtk::glib::Propagation::Stop
    });
    #[cfg(feature = "native-e2e")]
    let composed_pixel_player = player.clone();
    #[cfg(feature = "native-e2e")]
    let composed_pixel_overlay = overlay.clone();
    // Reading the whole root window is far too costly to repeat every frame.
    #[cfg(feature = "native-e2e")]
    let probe_tick = std::cell::Cell::new(0u32);
    let tick_player = player.clone();
    // The frame clock ticks for as long as the window is on screen, whether or
    // not there is anything playing. Drawing on every one of those ticks asked
    // mpv's renderer and the GL driver behind it for a frame sixty times a
    // second from the moment Toka opened — with no file loaded, with the video
    // paused, all night — and the memory that costs is never handed back: an
    // idle Toka grew by about a gigabyte an hour until the desktop killed it.
    // mpv is asked instead, and only draws when it says there is a frame.
    video_area.add_tick_callback(move |area, _| {
        if tick_player.wants_frame() {
            area.queue_render();
        }
        #[cfg(feature = "native-e2e")]
        if let Some(window) = composed_pixel_overlay.window() {
            let bounds = area.allocation();
            // Capturing the overlay's GDK window excludes its native GL child
            // on X11. Capture the screen root at the child's absolute point so
            // this sees the pixel the desktop compositor actually presented.
            let (_, origin_x, origin_y) = window.origin();
            let x = origin_x + bounds.x() + bounds.width() / 2;
            let y = origin_y + bounds.y() + bounds.height() / 2;
            if let Some(root) = window.screen().root_window() {
                if let Some(pixbuf) = root.pixbuf(x, y, 1, 1) {
                    let bytes = pixbuf.read_pixel_bytes();
                    if let Some(rgb) = bytes.as_ref().get(..3) {
                        composed_pixel_player.record_composed_pixel([rgb[0], rgb[1], rgb[2]]);
                    }
                }
                let tick = probe_tick.get().wrapping_add(1);
                probe_tick.set(tick);
                if tick % 30 == 0 {
                    let alloc = (bounds.x(), bounds.y(), bounds.width(), bounds.height());
                    if let Some(probe) = scan_root_window(&root, (origin_x, origin_y), alloc) {
                        composed_pixel_player.record_composed_probe(probe);
                    }
                }
            }
        }
        gtk::glib::ControlFlow::Continue
    });

    #[allow(deprecated)]
    let (bounds_sender, bounds_receiver) =
        gtk::glib::MainContext::channel::<VideoBounds>(gtk::glib::Priority::default());
    let bounds_area = video_area.clone();
    bounds_receiver.attach(None, move |bounds| {
        bounds_area.set_margin_start(bounds.x.max(0));
        bounds_area.set_margin_top(bounds.y.max(0));
        bounds_area.set_size_request(bounds.width.max(1), bounds.height.max(1));
        bounds_area.set_visible(bounds.visible);
        gtk::glib::ControlFlow::Continue
    });
    *VIDEO_BOUNDS_SENDER
        .lock()
        .map_err(|_| "The video bounds channel stopped unexpectedly.")? = Some(bounds_sender);
    overlay.show_all();
    Ok(())
}

pub fn set_bounds(x: i32, y: i32, width: i32, height: i32, visible: bool) {
    if let Ok(sender) = VIDEO_BOUNDS_SENDER.lock() {
        if let Some(sender) = sender.as_ref() {
            let _ = sender.send(VideoBounds {
                x,
                y,
                width,
                height,
                visible,
            });
        }
    }
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PlaybackState {
    duration: f64,
    current_time: f64,
    paused: bool,
    ended: bool,
    /// How fast the open file's frames run, so the player can skip by a real
    /// frame rather than by an assumed one. Zero until mpv has read a rate.
    frame_rate: f64,
    #[cfg(feature = "native-e2e")]
    frame_color: Option<[u8; 3]>,
    #[cfg(feature = "native-e2e")]
    render_size: Option<[c_int; 2]>,
    #[cfg(feature = "native-e2e")]
    framebuffer: Option<c_int>,
    #[cfg(feature = "native-e2e")]
    render_count: u64,
    #[cfg(feature = "native-e2e")]
    video_format: Option<String>,
    #[cfg(feature = "native-e2e")]
    vo_configured: Option<bool>,
    #[cfg(feature = "native-e2e")]
    display_size: Option<[i64; 2]>,
    #[cfg(feature = "native-e2e")]
    decoder_frame_drops: Option<i64>,
    #[cfg(feature = "native-e2e")]
    vo_frame_drops: Option<i64>,
    #[cfg(feature = "native-e2e")]
    probe_colors: Option<[[u8; 3]; 5]>,
    #[cfg(feature = "native-e2e")]
    max_center_color: [u8; 3],
    #[cfg(feature = "native-e2e")]
    max_any_color: [u8; 3],
    #[cfg(feature = "native-e2e")]
    blue_render_count: u64,
    #[cfg(feature = "native-e2e")]
    gl_error: u32,
    #[cfg(feature = "native-e2e")]
    gl_renderer: Option<String>,
    #[cfg(feature = "native-e2e")]
    gl_version: Option<String>,
    #[cfg(feature = "native-e2e")]
    grid: Option<Vec<String>>,
    #[cfg(feature = "native-e2e")]
    grid_render_index: u64,
    #[cfg(feature = "native-e2e")]
    video_rect_margins: Option<[i64; 4]>,
    #[cfg(feature = "native-e2e")]
    composed_frame_color: Option<[u8; 3]>,
    #[cfg(feature = "native-e2e")]
    visible_blue_render_count: u64,
    #[cfg(feature = "native-e2e")]
    composed_probe: Option<ComposedProbe>,
}

pub fn load(player: &NativePlayer, path: &str) -> Result<(), String> {
    // Whatever went wrong drawing the last file described that file, not this
    // one. Left in place it would fail every `state` poll from here on and put
    // the viewer in front of an error page for a video that plays perfectly.
    player.clear_recoverable_render_error();
    player.with_mpv(|mpv| mpv.command(&["loadfile", path, "replace"]))
}

pub fn set_paused(player: &NativePlayer, paused: bool) -> Result<(), String> {
    player.with_mpv(|mpv| mpv.set_flag("pause", paused))
}
/// The speeds the player controls offer, widened to the range mpv itself
/// accepts so every entry in `SPEEDS` (`src/App.tsx`) reaches the engine.
const MIN_SPEED: f64 = 0.01;
const MAX_SPEED: f64 = 100.0;

fn checked_speed(speed: f64) -> Result<f64, String> {
    if !speed.is_finite() || !(MIN_SPEED..=MAX_SPEED).contains(&speed) {
        return Err(format!(
            "Playback speed must be between {MIN_SPEED}× and {MAX_SPEED}×."
        ));
    }
    Ok(speed)
}

pub fn set_speed(player: &NativePlayer, speed: f64) -> Result<(), String> {
    let speed = checked_speed(speed)?;
    player.with_mpv(|mpv| mpv.set_double("speed", speed))
}

pub fn set_volume(player: &NativePlayer, volume: f64) -> Result<(), String> {
    player.with_mpv(|mpv| mpv.set_double("volume", volume.clamp(0.0, 100.0)))
}

pub fn rotation(player: &NativePlayer) -> Result<i32, String> {
    player.with_mpv(|mpv| Ok(mpv.get_i64("video-rotate").unwrap_or(0).rem_euclid(360) as i32))
}

pub fn set_rotation(player: &NativePlayer, degrees: i32) -> Result<(), String> {
    player.with_mpv(|mpv| mpv.set_i64("video-rotate", i64::from(degrees.rem_euclid(360))))
}

/// Overrides the picture's shape, or hands it back to mpv with a negative
/// ratio. mpv applies this to the source before `video-rotate`, so the override
/// means the same thing however the video is turned.
pub fn set_aspect(player: &NativePlayer, ratio: f64) -> Result<(), String> {
    player.with_mpv(|mpv| mpv.set_double("video-aspect-override", ratio.max(-1.0)))
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SubtitleTrack {
    pub id: i64,
    pub label: String,
    pub external: bool,
}

/// Every subtitle track mpv knows about for the loaded file: embedded streams
/// and the sidecar files `sub-auto` picked up beside it.
pub fn subtitle_tracks(player: &NativePlayer) -> Result<Vec<SubtitleTrack>, String> {
    player.with_mpv(|mpv| {
        let count = mpv.get_i64("track-list/count").unwrap_or(0).max(0);
        let mut tracks = Vec::new();
        for index in 0..count {
            if mpv
                .get_string(&format!("track-list/{index}/type"))
                .as_deref()
                != Some("sub")
            {
                continue;
            }
            let Some(id) = mpv.get_i64(&format!("track-list/{index}/id")) else {
                continue;
            };
            tracks.push(SubtitleTrack {
                id,
                label: subtitle_label(
                    mpv.get_string(&format!("track-list/{index}/title"))
                        .as_deref(),
                    mpv.get_string(&format!("track-list/{index}/lang"))
                        .as_deref(),
                    id,
                ),
                external: mpv
                    .get_flag(&format!("track-list/{index}/external"))
                    .unwrap_or(false),
            });
        }
        Ok(tracks)
    })
}

fn subtitle_label(title: Option<&str>, language: Option<&str>, id: i64) -> String {
    let title = title.filter(|value| !value.is_empty());
    let language = language.filter(|value| !value.is_empty());
    match (title, language) {
        (Some(title), Some(language)) => format!("{title} ({})", language.to_uppercase()),
        (Some(title), None) => title.to_owned(),
        (None, Some(language)) => language.to_uppercase(),
        (None, None) => format!("Track {id}"),
    }
}

/// Selects a subtitle track, or turns subtitles off when given `None`.
pub fn set_subtitle(player: &NativePlayer, id: Option<i64>) -> Result<(), String> {
    let value = id.map_or_else(|| "no".to_owned(), |id| id.to_string());
    player.with_mpv(|mpv| mpv.command(&["set", "sid", &value]))
}

pub fn seek(player: &NativePlayer, seconds: f64) -> Result<(), String> {
    player.with_mpv(|mpv| mpv.command(&["seek", &seconds.max(0.0).to_string(), "absolute+exact"]))
}

/// Advances or reverses one decoded frame and returns mpv's resulting time.
/// The command call is synchronous, so the read below observes the frame the
/// player stepped to; when the property itself is unavailable the caller
/// falls back to its estimate and says so.
pub fn step_frame(player: &NativePlayer, forward: bool) -> Result<Option<f64>, String> {
    player.with_mpv(|mpv| {
        let command = if forward {
            "frame-step"
        } else {
            "frame-back-step"
        };
        mpv.command(&[command])?;
        Ok(mpv.get_double("time-pos"))
    })
}

/// Shows a transient message over the native video surface.
pub fn show_text(player: &NativePlayer, message: &str, duration_ms: u32) -> Result<(), String> {
    let duration = duration_ms.clamp(1, 60_000).to_string();
    player.with_mpv(|mpv| mpv.command(&["show-text", message, &duration]))
}

/// The open file's frame rate, or zero while nothing plausible is known. The
/// container's declared rate is what a frame-accurate seek should use; mpv's
/// running estimate stands in for containers that declare nothing, and both
/// can report nonsense, so anything outside what a video could actually be is
/// treated as unknown rather than passed on.
fn frame_rate(mpv: &Mpv) -> f64 {
    let plausible = |fps: f64| (1.0..=1000.0).contains(&fps).then_some(fps);
    mpv.get_double("container-fps")
        .and_then(plausible)
        .or_else(|| mpv.get_double("estimated-vf-fps").and_then(plausible))
        .unwrap_or(0.0)
}

pub fn state(player: &NativePlayer) -> Result<PlaybackState, String> {
    if let Some(error) = player.render_error() {
        return Err(error);
    }
    player.with_mpv(|mpv| {
        Ok(PlaybackState {
            duration: mpv.get_double("duration").unwrap_or(0.0),
            current_time: mpv.get_double("time-pos").unwrap_or(0.0),
            paused: mpv.get_flag("pause").unwrap_or(true),
            ended: mpv.get_flag("eof-reached").unwrap_or(false),
            frame_rate: frame_rate(mpv),
            #[cfg(feature = "native-e2e")]
            frame_color: mpv.last_frame_color,
            #[cfg(feature = "native-e2e")]
            render_size: mpv.last_render_size,
            #[cfg(feature = "native-e2e")]
            framebuffer: mpv.last_framebuffer,
            #[cfg(feature = "native-e2e")]
            render_count: mpv.render_count,
            #[cfg(feature = "native-e2e")]
            video_format: mpv.get_string("video-format"),
            #[cfg(feature = "native-e2e")]
            vo_configured: mpv.get_flag("vo-configured"),
            #[cfg(feature = "native-e2e")]
            display_size: match (mpv.get_i64("dwidth"), mpv.get_i64("dheight")) {
                (Some(width), Some(height)) => Some([width, height]),
                _ => None,
            },
            #[cfg(feature = "native-e2e")]
            decoder_frame_drops: mpv.get_i64("decoder-frame-drop-count"),
            #[cfg(feature = "native-e2e")]
            vo_frame_drops: mpv.get_i64("frame-drop-count"),
            #[cfg(feature = "native-e2e")]
            probe_colors: mpv.last_probe_colors,
            #[cfg(feature = "native-e2e")]
            max_center_color: mpv.max_center_color,
            #[cfg(feature = "native-e2e")]
            max_any_color: mpv.max_any_color,
            #[cfg(feature = "native-e2e")]
            blue_render_count: mpv.blue_render_count,
            #[cfg(feature = "native-e2e")]
            gl_error: mpv.last_gl_error,
            #[cfg(feature = "native-e2e")]
            gl_renderer: mpv.gl_renderer.clone(),
            #[cfg(feature = "native-e2e")]
            gl_version: mpv.gl_version.clone(),
            #[cfg(feature = "native-e2e")]
            grid: mpv.last_grid.clone(),
            #[cfg(feature = "native-e2e")]
            grid_render_index: mpv.last_grid_render_index,
            #[cfg(feature = "native-e2e")]
            video_rect_margins: match (
                mpv.get_i64("osd-dimensions/ml"),
                mpv.get_i64("osd-dimensions/mr"),
                mpv.get_i64("osd-dimensions/mt"),
                mpv.get_i64("osd-dimensions/mb"),
            ) {
                (Some(left), Some(right), Some(top), Some(bottom)) => {
                    Some([left, right, top, bottom])
                }
                _ => None,
            },
            #[cfg(feature = "native-e2e")]
            composed_frame_color: player.composed_frame_color(),
            #[cfg(feature = "native-e2e")]
            visible_blue_render_count: player.visible_blue_render_count(),
            #[cfg(feature = "native-e2e")]
            composed_probe: player.composed_probe(),
        })
    })
}

pub fn stop(player: &NativePlayer) -> Result<(), String> {
    player.with_mpv(|mpv| mpv.command(&["stop"]))
}

#[cfg(any(feature = "native-e2e", test))]
fn rgb_from_rgba(color: [u8; 4]) -> [u8; 3] {
    [color[0], color[1], color[2]]
}

#[cfg(test)]
mod tests {
    use super::{
        checked_speed, gdk_backend_to_force, load, mount_video_over_web_view, mount_web_view_over_video, rgb_from_rgba,
        state, subtitle_label, NativePlayer,
    };
    use gtk::prelude::*;
    use std::ffi::OsStr;
    use std::sync::Arc;

    #[test]
    fn forces_x11_only_when_the_user_has_not_chosen_a_backend() {
        assert_eq!(gdk_backend_to_force(None), Some("x11"));
        assert_eq!(gdk_backend_to_force(Some(OsStr::new(""))), Some("x11"));
        assert_eq!(gdk_backend_to_force(Some(OsStr::new("wayland"))), None);
        assert_eq!(gdk_backend_to_force(Some(OsStr::new("x11"))), None);
    }

    // Rendering for real needs a libmpv handle and a live OpenGL context, and
    // starting libmpv from a test only to throw it away is a good way to crash
    // the test binary. So these run a player that has no handle at all: `load`
    // and `state` both clear and report the render error before they reach mpv,
    // which is all that is under test. What they then make of the path is not.
    fn player_without_mpv() -> Arc<NativePlayer> {
        NativePlayer::from_mpv(Err("This player has no video engine.".to_owned()))
    }

    // The frame clock ticks whether or not anything is playing, so what the
    // tick callback asks before drawing is the whole of the fix: a player with
    // nothing behind it must answer no, or an engine that failed to start would
    // still be drawn sixty times a second for as long as Toka was open.
    #[test]
    fn never_asks_to_draw_without_a_video_engine() {
        let player = player_without_mpv();

        assert!(
            !player.wants_frame(),
            "there is no engine to produce a frame, so there is nothing to draw"
        );
    }

    #[test]
    fn forgets_a_failed_render_once_the_next_file_loads() {
        let player = player_without_mpv();
        player.record_render_failure("The last file could not be drawn.".to_owned());
        assert_eq!(
            state(&player).err().as_deref(),
            Some("The last file could not be drawn."),
            "the failure reaches the frontend while that file is open"
        );

        let _ = load(&player, "/videos/next.mp4");

        assert_eq!(
            player.render_error(),
            None,
            "the next file starts without the previous file's failure"
        );
    }

    #[test]
    fn keeps_reporting_an_opengl_setup_failure_whatever_loads_next() {
        let player = player_without_mpv();
        player.set_fatal_render_error("OpenGL context creation failed".to_owned());

        let _ = load(&player, "/videos/next.mp4");

        assert_eq!(
            state(&player).err().as_deref(),
            Some("OpenGL context creation failed"),
            "nothing will ever draw again, so loading a file cannot clear this"
        );
    }

    #[test]
    fn reports_the_setup_failure_behind_the_renders_it_breaks() {
        let player = player_without_mpv();
        player.set_fatal_render_error("OpenGL context creation failed".to_owned());
        player.record_render_failure("The file could not be drawn.".to_owned());

        assert_eq!(
            state(&player).err().as_deref(),
            Some("OpenGL context creation failed"),
            "the cause outranks the failures it produces"
        );
    }

    // A `GtkEntry` stands in for the WebView: the reparenting under test is
    // plain GTK container work, and an entry takes the keyboard the same way
    // without needing a web process or a GL context. GTK binds itself to the
    // first thread that initialises it and the test harness runs each test on
    // its own thread, so every GTK check has to live in this one test.
    #[test]
    fn leaves_keyboard_and_pointer_to_the_web_view_under_the_video() {
        gtk::init().expect("GTK needs a display to run this test.");
        let window = gtk::Window::new(gtk::WindowType::Toplevel);
        let vbox = gtk::Box::new(gtk::Orientation::Vertical, 0);
        let web_view = gtk::Entry::new();
        vbox.pack_start(&web_view, true, true, 0);
        window.add(&vbox);
        window.show_all();
        web_view.grab_focus();
        assert!(web_view.is_focus(), "the web view starts with the keyboard");

        let overlay = gtk::Overlay::new();
        mount_web_view_over_video(&vbox, web_view.upcast_ref(), &overlay);

        assert!(
            web_view.is_focus(),
            "the web view still holds the keyboard once it is inside the overlay"
        );

        let video_area = gtk::GLArea::new();
        mount_video_over_web_view(&overlay, &video_area);

        assert!(
            overlay.is_overlay_pass_through(&video_area),
            "the page under the video handles clicks on it, such as play and pause"
        );
    }

    #[test]
    fn extracts_rgb_from_an_aligned_rgba_pixel() {
        assert_eq!(rgb_from_rgba([12, 34, 56, 255]), [12, 34, 56]);
    }

    #[test]
    fn accepts_every_speed_the_player_controls_offer() {
        // Mirrors SPEEDS in src/App.tsx: the slowest and fastest entries there
        // have to survive the round trip to mpv.
        for speed in [0.1, 0.25, 0.5, 0.75, 1.0, 1.25, 1.5, 2.0, 3.0, 4.0] {
            assert_eq!(checked_speed(speed), Ok(speed));
        }
    }

    #[test]
    fn rejects_speeds_mpv_cannot_play() {
        assert!(checked_speed(0.0).is_err());
        assert!(checked_speed(-1.0).is_err());
        assert!(checked_speed(200.0).is_err());
        assert!(checked_speed(f64::NAN).is_err());
        assert!(checked_speed(f64::INFINITY).is_err());
    }

    #[test]
    fn names_subtitle_tracks_from_whatever_metadata_the_file_carries() {
        assert_eq!(subtitle_label(Some("Forced"), Some("en"), 1), "Forced (EN)");
        assert_eq!(subtitle_label(Some("Commentary"), None, 1), "Commentary");
        assert_eq!(subtitle_label(None, Some("pt"), 2), "PT");
        assert_eq!(subtitle_label(Some(""), Some(""), 3), "Track 3");
    }
}
