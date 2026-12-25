pub mod connections;
#[cfg(test)]
mod credential_tests;
pub mod credentials;
pub mod db;
pub mod http_debug;
pub mod image_management;
pub mod kafka;
pub mod kube_import;
#[cfg(test)]
mod kube_import_tests;
pub mod kubectl_terminal;
pub mod kubernetes;
pub mod minio_service;
pub mod nacos;
#[cfg(test)]
mod profile_tests;
pub mod profiles;
pub mod ssh;

use std::sync::Arc;
use tauri::Manager;

pub fn run() {
    tauri::Builder::default()
        .plugin(tauri_plugin_single_instance::init(|app, _, _| {
            if let Some(window) = app.get_webview_window("main") {
                let _ = window.show();
                let _ = window.unminimize();
                let _ = window.set_focus();
            }
        }))
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_clipboard_manager::init())
        .manage(Arc::new(ssh::SshService::default()))
        .manage(db::DbService::default())
        .manage(minio_service::MinioService::default())
        .manage(nacos::NacosService::default())
        .manage(http_debug::HttpService::default())
        .manage(image_management::ImageOperations::default())
        .manage(kubernetes::KubeRuntimes::default())
        .setup(|app| {
            let connections = connections::Connections::open(
                app.path().app_config_dir()?.join("profiles-v1.json"),
            )
            .map_err(std::io::Error::other)?;
            app.manage(Arc::new(connections));
            app.manage(http_debug::library::LibraryStore::open(
                app.path().app_config_dir()?.join("http-library-v1.json"),
            ));
            app.manage(
                kubectl_terminal::runtime::TerminalService::new(
                    app.path().app_cache_dir()?.join("kubectl-terminals-v1"),
                )
                .map_err(std::io::Error::other)?,
            );
            if let Some(window) = app.get_webview_window("main") {
                window.set_title(&format!(
                    "{} · 运维工作台 {}",
                    app.config().product_name.as_deref().unwrap_or("OpsPier"),
                    env!("CARGO_PKG_VERSION")
                ))?;
            }
            app.state::<Arc<ssh::SshService>>()
                .initialize(app.path().app_config_dir()?.join("host-pins.json"));
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            image_management::images_list,
            image_management::images_pull,
            image_management::images_push,
            image_management::images_target_reference,
            image_management::images_validate_proxy,
            image_management::images_apply_docker_proxy,
            http_debug::http_execute,
            http_debug::http_cancel,
            http_debug::library::http_library_list,
            http_debug::library::http_library_load,
            http_debug::library::http_library_save,
            http_debug::library::http_library_remove,
            connections::kube_test_connection,
            connections::profiles_list,
            connections::profiles_test_nacos,
            connections::profiles_connect_nacos,
            nacos::nacos_namespaces,
            nacos::nacos_close,
            nacos::config::nacos_configs,
            nacos::config::nacos_config,
            nacos::config::nacos_publish,
            nacos::config::nacos_delete_config,
            nacos::config::nacos_history,
            nacos::config::nacos_history_config,
            nacos::config::nacos_rollback,
            nacos::naming::nacos_services,
            nacos::naming::nacos_service,
            nacos::naming::nacos_update_service,
            nacos::naming::nacos_update_instance,
            connections::profiles_test_minio,
            connections::profiles_connect_minio,
            minio_service::minio_buckets,
            minio_service::minio_objects,
            minio_service::preview::minio_preview,
            minio_service::preview::minio_close_preview,
            minio_service::transfer::minio_upload,
            minio_service::transfer::minio_download,
            minio_service::transfer::minio_transfer,
            minio_service::transfer::minio_cancel_transfer,
            minio_service::minio_delete,
            minio_service::minio_close,
            kafka::kafka_cluster,
            kafka::kafka_broker,
            kafka::kafka_topic,
            kafka::kafka_messages,
            kafka::kafka_produce,
            kafka::kafka_schema_subjects,
            kafka::kafka_schema_versions,
            kafka::kafka_schema_get,
            kafka::kafka_schema_register,
            kafka::kafka_schema_delete,
            kafka::kafka_acls,
            kafka::kafka_scram_users,
            kafka::kafka_scram_user,
            kafka::kafka_connectors,
            kafka::kafka_connector_detail,
            kafka::kafka_connector_config,
            kafka::kafka_connector_put_config,
            kafka::kafka_connector_restart,
            kafka::kafka_connector_restart_task,
            kafka::kafka_groups,
            kafka::kafka_delete_group,
            kafka::kafka_mutate_topic,
            connections::profiles_save,
            connections::profiles_remove,
            connections::profiles_retry_cleanup,
            connections::profiles_import_legacy,
            connections::profiles_import_kube,
            connections::profiles_discard_import,
            connections::profiles_connect_db,
            connections::profiles_test_db,
            connections::profiles_probe_ssh,
            connections::profiles_connect_ssh,
            connections::profiles_upload_ssh,
            connections::profiles_download_ssh,
            connections::profiles_open_kube,
            ssh::ssh_test_probe,
            ssh::ssh_test_authenticate,
            ssh::ssh_probe,
            ssh::ssh_connect,
            ssh::ssh_poll,
            ssh::ssh_input,
            ssh::ssh_resize,
            ssh::ssh_disconnect,
            db::db_test_connection,
            db::db_connect,
            db::db_disconnect,
            db::db_databases,
            db::db_tables,
            db::db_describe,
            db::db_query,
            db::db_query_page,
            db::db_cancel,
            db::db_export_csv,
            db::db_forget_query,
            kubectl_terminal::runtime::terminal_open,
            kubectl_terminal::runtime::terminal_input,
            kubectl_terminal::runtime::terminal_poll,
            kubectl_terminal::runtime::terminal_resize,
            kubectl_terminal::runtime::terminal_namespace,
            kubectl_terminal::runtime::terminal_close,
            kubernetes::kube_open,
            kubernetes::kube_select,
            kubernetes::kube_namespaces,
            kubernetes::kube_list,
            kubernetes::query::kube_query,
            kubernetes::query::kube_cancel_query,
            kubernetes::query::kube_resources,
            kubernetes::query::kube_resource_detail,
            kubernetes::query::kube_resource_logs_start,
            kubernetes::kube_detail,
            kubernetes::kube_watch,
            kubernetes::kube_logs_start,
            kubernetes::kube_logs_poll,
            kubernetes::kube_logs_stop,
            kubernetes::kube_stop,
            kubernetes::kube_close,
        ])
        .build(tauri::generate_context!())
        .expect("OpsPier 桌面启动失败")
        .run(|app, event| {
            if matches!(event, tauri::RunEvent::Exit) {
                if let Some(service) = app.try_state::<kubectl_terminal::runtime::TerminalService>()
                {
                    service.close_all();
                }
            }
        });
}
