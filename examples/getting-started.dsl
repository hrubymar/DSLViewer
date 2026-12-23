workspace "Getting Started" "Ukázkový C4 model" {

    model {
        user = person "Uživatel" "Používá systém."
        system = softwareSystem "Softwarový systém" "Dělá užitečné věci." {
            webapp = container "Webová aplikace" "Poskytuje uživatelské rozhraní." "Node.js a Electron"
            api = container "API" "Poskytuje funkcionalitu přes JSON/HTTPS." "Node.js"
            database = container "Databáze" "Ukládá data." "PostgreSQL" "Database"
        }
        email = softwareSystem "E-mailový systém" "Odesílá e-maily." "Existing System"

        user -> webapp "Používá" "HTTPS"
        webapp -> api "Volá" "JSON/HTTPS"
        api -> database "Čte a zapisuje" "SQL"
        api -> email "Odesílá e-maily přes" "SMTP"
        email -> user "Posílá e-maily"
    }

    views {
        systemContext system "SystemContext" {
            include *
            autoLayout lr
        }

        container system "Containers" {
            include *
            autoLayout lr
        }

        styles {
            element "Existing System" {
                background #999999
                color #ffffff
            }
            element "Database" {
                shape Cylinder
            }
        }
    }
}
