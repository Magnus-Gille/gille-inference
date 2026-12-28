// Compiles one command program of a Loom package for the M5's GPU (gfx1151, 40 units), without a GPU, and names every
// kernel that fails. It found that max_sessions 4 breaks the Qwen 4 package (INFER-745). It runs nothing.
//
// Build:  cc -I<hrx-system>/loom/binding/c/include compile-check.c -o compile-check -L<wheel>/bin -lloomc -Wl,-rpath,<wheel>/bin
// Link:   loom-link --mode=link --library=<each .loom library in the package's model.json> --root=@<program>
//           --allow-unresolved --output=linked.loom
// Run:    compile-check linked.loom <program> <config key>=<value> ...
// Exits 1 when a kernel fails, 2 when there was nothing to compile. The config values are what the package's
// prepare.loom sets for that stage.
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

#include "loomc/loomc.h"
#include "loomc/target/amdgpu.h"
#include "loomc/target/cmd.h"

#define ALLOC loomc_allocator_system()
#define STR(x) loomc_make_cstring_view(x)
#define OPTIONS(kind, type_name, name, ...) type_name name = {.type = kind, .structure_size = sizeof(name), __VA_ARGS__}
#define CHECK(call)                                                                   \
  do {                                                                                \
    loomc_status_t status_ = (call);                                                  \
    if (!loomc_status_is_ok(status_)) {                                               \
      loomc_string_view_t text_ = loomc_status_message(status_);                      \
      fprintf(stderr, "%s: %.*s\n", #call, (int)text_.size, text_.data);              \
      exit(2);                                                                        \
    }                                                                                 \
  } while (0)

enum { MAX_KERNELS = 4096, MAX_CONFIG = 64 };
static loomc_request_t* requests[MAX_KERNELS];
static size_t request_count;

static loomc_status_t collect(void* unused, loomc_request_t* request) {
  (void)unused;
  if (request_count == MAX_KERNELS) exit(2);
  requests[request_count++] = request;
  return loomc_ok_status();
}

static bool succeeded(const loomc_result_t* result, const char* what) {
  if (loomc_result_succeeded(result)) return true;
  for (size_t i = 0; i < loomc_result_diagnostic_count(result); ++i) {
    const loomc_diagnostic_t* d = loomc_result_diagnostic_at(result, i);
    fprintf(stderr, "%s [%.*s] %.*s\n", what, (int)d->code.size, d->code.data, (int)d->message.size, d->message.data);
  }
  return false;
}

int main(int argc, char** argv) {
  if (argc < 3 || argc - 3 > MAX_CONFIG) return fprintf(stderr, "usage: compile-check <linked.loom> <program> [key=value ...]\n"), 2;
  loomc_target_environment_t* environment;
  CHECK(loomc_target_environment_create_amdgpu(ALLOC, &environment));
  OPTIONS(LOOMC_STRUCTURE_TYPE_CONTEXT_TARGET_OPTIONS, loomc_context_target_options_t, targets, .target_environment = environment);
  OPTIONS(LOOMC_STRUCTURE_TYPE_CONTEXT_OPTIONS, loomc_context_options_t, context_options, .next = &targets);
  loomc_context_t* context;
  CHECK(loomc_context_create(&context_options, ALLOC, &context));
  loomc_workspace_t* workspace;
  CHECK(loomc_workspace_create(NULL, ALLOC, &workspace));
  OPTIONS(LOOMC_STRUCTURE_TYPE_AMDGPU_PROFILE_OPTIONS, loomc_amdgpu_profile_options_t, profile_options,
          .identifier = STR("gfx1151"), .identity = {.target = STR("gfx1151")});
  loomc_target_profile_t *base, *profile;
  CHECK(loomc_target_profile_create_amdgpu(environment, &profile_options, ALLOC, &base));
  CHECK(loomc_target_profile_refine_execution_unit_count(base, 40, ALLOC, &profile));

  OPTIONS(LOOMC_STRUCTURE_TYPE_SOURCE_LOAD_OPTIONS, loomc_source_load_options_t, load);
  loomc_source_t* source;
  CHECK(loomc_source_create_from_path(STR(argv[1]), &load, ALLOC, &source));
  loomc_link_index_builder_t* builder;
  CHECK(loomc_link_index_builder_allocate(context, NULL, ALLOC, &builder));
  loomc_link_index_source_options_t provider = {.provider_name = STR("package"), .role = LOOMC_LINK_PROVIDER_ROLE_INPUT};
  CHECK(loomc_link_index_builder_add_source(builder, source, &provider, NULL));
  loomc_link_index_t* index;
  loomc_result_t* result;
  CHECK(loomc_link_index_builder_finish(builder, &index, &result));
  if (!succeeded(result, "index")) return 2;
  loomc_link_index_symbol_t root = {0};
  if (!loomc_link_index_lookup_global(index, STR(argv[2]), &root)) return fprintf(stderr, "no program %s\n", argv[2]), 2;

  loomc_config_binding_t bindings[MAX_CONFIG];
  for (int i = 3; i < argc; ++i) {
    char* equals = strchr(argv[i], '=');
    if (equals == NULL) return fprintf(stderr, "not key=value: %s\n", argv[i]), 2;
    *equals = 0;
    bindings[i - 3] = (loomc_config_binding_t){.key = STR(argv[i]), .value = STR(equals + 1)};
  }
  loomc_cmd_compiler_t* commands;
  CHECK(loomc_cmd_compiler_create(index, NULL, ALLOC, &commands));
  OPTIONS(LOOMC_STRUCTURE_TYPE_CMD_PROGRAM_PRODUCT_OPTIONS, loomc_cmd_program_product_options_t, build, .compiler = commands,
          .root_symbol_ordinals = &root.ordinal, .root_symbol_count = 1,
          .config = {.bindings = bindings, .binding_count = (size_t)(argc - 3)}, .target_profile = profile,
          .request_sink = {.publish = collect});
  loomc_product_t* program;
  CHECK(loomc_cmd_program_product_build(workspace, &build, ALLOC, &program, &result));
  if (!succeeded(result, "program")) return 2;

  loomc_compiler_t* compiler;
  CHECK(loomc_compiler_create(context, NULL, ALLOC, &compiler));
  OPTIONS(LOOMC_STRUCTURE_TYPE_TARGET_PIPELINE_OPTIONS, loomc_target_pipeline_options_t, pipeline_options,
          .identifier = STR("prepared-low"), .kind = LOOMC_TARGET_PIPELINE_KIND_PREPARED_LOW, .source_to_low_max_errors = 20);
  loomc_pass_program_t* pipeline;
  CHECK(loomc_pass_program_create_from_target_pipeline(context, &pipeline_options, ALLOC, &pipeline, &result));
  if (!succeeded(result, "pipeline")) return 2;
  size_t failed = 0;
  for (size_t i = 0; i < request_count; ++i) {
    OPTIONS(LOOMC_STRUCTURE_TYPE_COMPILE_OPTIONS, loomc_compile_options_t, options, .module_name = STR("kernel"),
            .artifact_flags = LOOMC_COMPILE_ARTIFACT_FLAG_MODULE_BYTECODE);
    loomc_workspace_t* scratch;
    CHECK(loomc_workspace_create(NULL, ALLOC, &scratch));
    loomc_product_t* kernel = NULL;
    CHECK(loomc_compile_request(compiler, scratch, pipeline, requests[i], &options, ALLOC, &kernel, &result));
    if (!succeeded(result, "kernel")) ++failed;
    loomc_product_release(kernel);
    loomc_result_release(result);
    loomc_workspace_release(scratch);
  }
  printf("%s: %zu kernels, %zu failed\n", argv[2], request_count, failed);
  return request_count == 0 ? 2 : failed != 0;
}
